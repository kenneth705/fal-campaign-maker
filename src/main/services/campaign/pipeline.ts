/**
 * Campaign media pipeline (spec §3.3, §3.4, §8).
 *
 * Every provider call goes through the durable GenerationQueue (request ids
 * persisted, restart recovery, no resubmission of uncertain requests). This
 * module only decides WHAT to generate and what to do with results:
 *
 *   master run = backgrounds per needed ratio family (nano-banana-pro)
 *              → H3 Max image-to-video footage from those stills
 *              + Gemini 3.8 Flash TTS voiceover → Scribe word timings → captions
 *              + ElevenLabs music + ElevenLabs sound effect
 *              → master still + master motion compositions (awaiting approval)
 *
 * Handlers are idempotent: completions may re-fire after restart, and
 * `advance` derives the next step from persisted job links only.
 */
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@shared/ipc/envelope'
import type { Concept } from '@shared/campaign/domain'
import {
  applyMontage,
  applyOps,
  characterSlot,
  overlayMotionTracks,
  buildComposition,
  compositionSchema,
  deriveFromMaster,
  pickArrangement,
  captionPlacementFor,
  refitCopy,
  type AudioItem,
  type BuildTarget,
  type CampaignComposition,
  type Captions,
  type CaptionSegment,
  type CreativeContent,
  type LayerPlacement,
  type MediaRef,
  type RatioClass
} from '@shared/campaign'
import { customPreset, findPreset } from '@shared/campaign/placements'
import { artDirectionWantsSuppliedFootage, detokenize, planSuppliedMedia, type SuppliedAsset } from '@shared/campaign/supplied-plan'
import { ratioClassOf, type Deliverable } from '@shared/campaign/deliverables'
import { fontsFromDirection } from '@shared/campaign/font-direction'
import { VOICE_REFERENCE_MIN_SEC, performanceDuration, performancePrompt } from '@shared/campaign/performance'
import { ffmpegPerformanceMedia, type PerformanceMediaTools } from './performance-media'
import { scribeWordSchema, type ScribeWord } from '@shared/domain/audio-disassembly'
import type { CompletionEvent, GenerationQueue } from '../../generation/queue'
import type { FalQueueAdapter } from '../../generation/adapter'
import type { CatalogService } from '../catalog'
import type { Logger } from '../logger'
import type { MediaService } from '../media'
import type { ProjectSessionService } from '../project-session'
import type { CampaignStore } from './store'
import type { CampaignAssetsRepository } from './assets-repo'
import type { Campaign } from '../../repositories/campaign'
import { advertisingBackgroundPrompt, advertisingMotionPrompt } from './advertising-guidance'
import { familyFor, type CampaignDesign, type DesignFamily } from '@shared/campaign/design'
import type { DesignOpInput } from '@shared/campaign/design-ops'
import { compositionOpSchema } from '@shared/campaign/ops'
import {
  copyZonesFor,
  generateDesign,
  platePromptFor,
  summarizeDesign,
  type DesignAssetSlot,
  type DesignCall,
  type DesignRequest,
  type GeneratedDesign,
  type PreviousDesignSummary
} from './design-prompt'
import { assembleStatic, assembleVideo, bannerLayout, captionRetimeOps, rebaseDesign, retimeDesign, type AssembleMedia, type CaptionCue, type VideoAudio } from './design-assemble'
import { letterboxCrop } from './design-compose'
import { stripPreEndCardText, wantsEndCardTextOnly } from '@shared/campaign/design-guards'

type BgFamily = 'square' | 'tall' | 'landscape'

export const ENDPOINTS = {
  image: 'fal-ai/nano-banana-pro',
  /** Background revisions edit the CURRENT background, so the approved style carries over. */
  imageEdit: 'fal-ai/nano-banana-pro/edit',
  footage: 'minimax/h3-max/image-to-video',
  /** Talking character: H3 Max reference-to-video speaks the lines on a green plate (keyed locally). */
  performance: 'minimax/h3-max/reference-to-video',
  /** Montage shots: independent subjects, generated long (5 s) and cut short. */
  montage: 'minimax/h3-max/text-to-video',
  vo: 'google/gemini-3.8-flash-tts',
  music: 'fal-ai/elevenlabs/music',
  sfx: 'fal-ai/elevenlabs/sound-effects/v2',
  transcribe: 'fal-ai/elevenlabs/speech-to-text/scribe-v2'
} as const

const DEFAULT_VOICE = 'Charon'

/** A deep, gravelly prebuilt voice when the direction asks for a trailer/announcer read. */
export function voiceFor(direction: string): string {
  if (/trailer|announcer|gravel|epic|deep|booming/i.test(direction)) return 'Algenib'
  if (/upbeat|energetic|playful|bright/i.test(direction)) return 'Puck'
  return DEFAULT_VOICE
}

/**
 * Captions use the actual speech TIMINGS but the known script's WORDS when the
 * word counts line up (Scribe hears brand names as common words: "fal" → "Fall").
 */
export function alignToScript(words: ScribeWord[], script: string): ScribeWord[] {
  const spoken = words.filter((w) => (w.type ?? 'word') === 'word' && w.text.trim())
  const tokens = script.split(/\s+/).filter(Boolean)
  if (!tokens.length || spoken.length !== tokens.length) return words
  let i = 0
  return words.map((w) => ((w.type ?? 'word') === 'word' && w.text.trim() ? { ...w, text: tokens[i++]! } : w))
}
/** Prebuilt voices of google/gemini-3.8-flash-tts (schema verified 2026-09-29). */
export const GEMINI_VOICES = ['Achernar', 'Achird', 'Algenib', 'Algieba', 'Alnilam', 'Aoede', 'Autonoe', 'Callirrhoe', 'Charon', 'Despina', 'Enceladus', 'Erinome', 'Fenrir', 'Gacrux', 'Iapetus', 'Kore', 'Laomedeia', 'Leda', 'Orus', 'Pulcherrima', 'Puck', 'Rasalgethi', 'Sadachbia', 'Sadaltager', 'Schedar', 'Sulafat', 'Umbriel', 'Vindemiatrix', 'Zephyr', 'Zubenelgenubi']

const runTargetSchema = z.object({
  run: z.string(),
  conceptId: z.string(),
  role: z.enum(['background', 'footage', 'vo', 'music', 'sfx', 'montage', 'performance', 'clip']),
  /** Role 'clip': the still (image layer revision) H3 Max animates; the result replaces those layers as video. */
  sourceRevisionId: z.string().nullable().default(null),
  family: z.enum(['square', 'tall', 'landscape']).nullable(),
  /** Montage shot index (role 'montage'). */
  index: z.number().int().nullable().default(null),
  subject: z.string().nullable().default(null),
  prompt: z.string(),
  duration: z.number(),
  stillFamilies: z.array(z.enum(['square', 'tall', 'landscape'])),
  videoFamilies: z.array(z.enum(['square', 'tall', 'landscape'])),
  motionFamily: z.enum(['square', 'tall', 'landscape']).nullable(),
  /** Regeneration targets (deliverable ids) — null for master runs. */
  targets: z.array(z.string()).nullable().default(null),
  /** Every purpose this run must produce (persisted before the first submit). */
  planned: z.array(z.string()).default([]),
  /** Job whose result this job continues (regeneration chains) — idempotency key. */
  chainOf: z.string().nullable().default(null),
  /** Background regeneration that EDITS the current plate (vs. a new scene). */
  plateEdit: z.boolean().default(false),
  /** 'supplied' = the motion master cuts the user's own clips (no H3 footage/montage jobs). */
  footageSource: z.enum(['generate', 'supplied']).default('generate'),
  /** Supplied clip asset ids, in montage order. */
  suppliedClips: z.array(z.string()).default([]),
  /** Supplied character overlays. */
  characters: z.array(z.object({ assetId: z.string(), position: z.enum(['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center']), motion: z.enum(['idle', 'pop', 'none']) })).default([]),
  /** Logo the user named in art direction (null = default choice). */
  logoAssetId: z.string().nullable().default(null),
  logoPosition: z.enum(['top', 'top-left', 'top-right']).nullable().default(null),
  /** Supplied images steering generated backgrounds (provenance). */
  styleRefs: z.array(z.string()).default([]),
  /** A supplied background image used as-is for every ratio family. */
  backgroundAssetId: z.string().nullable().default(null),
  /** fal glitch dust / triangle only for the fal brand or when art direction asks. */
  brandOrnaments: z.object({ dust: z.boolean(), triangle: z.boolean() }).nullable().default(null),
  /** campaign-design-v1 run (HyperFrames masters; design saved in designs/<run>.json). */
  design: z.boolean().default(false),
  /** Design redesign that replaces only one master (the other — e.g. an approved still — stays). */
  redesignOnly: z.enum(['still', 'motion']).nullable().default(null),
  /** Talking-character jobs (role 'performance'): the character art, voice reference, green plate and layer. */
  characterAssetId: z.string().nullable().default(null),
  voAssetId: z.string().nullable().default(null),
  plateAssetId: z.string().nullable().default(null),
  layerId: z.string().nullable().default(null),
  /** Design runs: no H3 footage (plate kept still, or no plate at all). */
  skipFootage: z.boolean().default(false),
  /** Design runs: the designer's camera/subject direction for the H3 plate animation. */
  footagePrompt: z.string().nullable().default(null),
  /** Design provenance (prompt version, model, seed, mechanism, call time). */
  designInfo: z
    .object({ promptVersion: z.string(), model: z.string(), seed: z.number(), mechanism: z.string(), ms: z.number(), attempts: z.number() })
    .nullable()
    .default(null)
})
type RunTarget = z.input<typeof runTargetSchema>

export interface PipelineDeps {
  session: ProjectSessionService
  media: MediaService
  generation: GenerationQueue
  catalog: CatalogService
  adapter: FalQueueAdapter
  logger: Logger
  context: (projectId: string) => {
    store: CampaignStore
    campaign: Campaign
    assets: CampaignAssetsRepository
    projectPath: string
  }
  notify: (projectId: string, text: string, kind?: 'status' | 'error') => void
  emit: (projectId: string, reason: string) => void
  brandFonts: (projectId: string) => Array<{ family: string; weightPs: (w: number) => string; libraryRevisionId?: string; style?: 'normal' | 'italic'; weight?: string }>
  /** Tighten a VO script to at most `maxWords` (LLM; the service owns the model). */
  shortenScript: (script: string, maxWords: number, direction: string) => Promise<string>
  /** Copy with claims the brief did not approve rewritten out (one LLM repair; identity when clean). */
  claimSafe?: (projectId: string, text: string, what: string) => Promise<string>
  /** One design-model round trip (Opus; the service owns the model). Absent = legacy template masters. */
  designCall?: DesignCall
  /** Green-plate + keying tools (ffmpeg preprocessing); injectable for tests. */
  performanceMedia?: PerformanceMediaTools
}

export function bgFamilyOf(cls: RatioClass): BgFamily {
  if (cls === 'tall' || cls === 'portrait' || cls === 'skyscraper') return 'tall'
  if (cls === 'landscape' || cls === 'banner') return 'landscape'
  return 'square'
}

const FAMILY_ASPECT: Record<BgFamily, string> = { square: '1:1', tall: '9:16', landscape: '16:9' }
const FAMILY_SIZE: Record<BgFamily, [number, number]> = { square: [1080, 1080], tall: [1080, 1920], landscape: [1920, 1080] }

/** Caption band: between the hero graphic and the headline block in tall and
 *  square frames, low-centre in wide ones — never on top of the headline. */
function captionPlacement(cls: RatioClass): LayerPlacement {
  const wide = cls === 'landscape' || cls === 'banner'
  return {
    anchor: wide ? [0.5, 0.97] : [0.5, 0.56],
    offset: [0, 0],
    pivot: [0.5, 1],
    size: { basis: 'region', w: wide ? 0.62 : 0.86 },
    relativeTo: 'safe'
  }
}

/** Group Scribe words into readable caption cues (≤ 6 words, ≤ 2.8 s, break on punctuation). */
export function captionCues(words: ScribeWord[], offset: number): CaptionSegment[] {
  const spoken = words.filter((w) => (w.type ?? 'word') === 'word' && w.text.trim())
  const cues: CaptionSegment[] = []
  let current: ScribeWord[] = []
  const flush = () => {
    if (!current.length) return
    const text = current.map((w) => w.text.trim()).join(' ').replace(/\s+([,.!?;:])/g, '$1')
    cues.push({ start: current[0]!.start + offset, end: current.at(-1)!.end + offset, text })
    current = []
  }
  for (const word of spoken) {
    current.push(word)
    const span = word.end - current[0]!.start
    if (current.length >= 6 || span >= 2.8 || /[.!?]$/.test(word.text.trim())) flush()
  }
  flush()
  // Merge fragments ("two.") into a neighbour so no cue flashes by.
  const wordCount = (c: CaptionSegment) => c.text.split(/\s+/).length
  for (let i = cues.length - 1; i >= 0; i--) {
    const cue = cues[i]!
    if (wordCount(cue) > 1 && cue.end - cue.start >= 0.7) continue
    const prev = cues[i - 1]
    const next = cues[i + 1]
    if (prev && wordCount(prev) + wordCount(cue) <= 8) {
      prev.text = `${prev.text} ${cue.text}`
      prev.end = cue.end
      cues.splice(i, 1)
    } else if (next && wordCount(next) + wordCount(cue) <= 8) {
      next.text = `${cue.text} ${next.text}`
      next.start = cue.start
      cues.splice(i, 1)
    }
  }
  // Close tiny gaps so captions don't flicker between cues.
  for (let i = 0; i < cues.length - 1; i++) {
    if (cues[i + 1]!.start - cues[i]!.end < 0.25) cues[i]!.end = cues[i + 1]!.start
  }
  return cues
}

function isDark(hex: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex)
  if (!m) return true
  const n = parseInt(m[1]!, 16)
  const lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255
  return lum < 0.5
}

/** Non-fal campaigns without a concept palette: neutral, no brand hue. */
const NEUTRAL_PALETTE = {
  background: '#101114',
  text: '#FFFFFF',
  accent: '#F5F5F5',
  ctaText: '#101114',
  dust: '#FFFFFF',
  dustSecondary: null
}

const FAL_PALETTE = {
  background: '#0B0A10',
  text: '#FFFFFF',
  accent: '#8B5CF6',
  ctaText: '#FFFFFF',
  dust: '#8B5CF6',
  dustSecondary: '#2DD4BF'
}

/**
 * The current master run = the run whose FIRST link was created last (every
 * run links all its initial jobs at start). A late follow-up job for an older
 * run never hijacks the pipeline, and runs whose backgrounds come from the
 * user's own media (no background job) are found the same way.
 */
export function latestRunOf<T extends { link: { purpose: string }; target: { run: string } }>(parsed: T[]): string | null {
  const first = new Map<string, number>()
  parsed.forEach((p, i) => {
    if (p.link.purpose.startsWith('regen:')) return
    if (!first.has(p.target.run)) first.set(p.target.run, i)
  })
  let best: string | null = null
  let at = -1
  for (const [run, i] of first) if (i > at) [best, at] = [run, i]
  return best
}

/** True when the brief is for the fal brand (fal-only ornaments: glitch dust, triangle). */
export function isFalBrand(brand: string): boolean {
  return /^fal(\.ai)?$/i.test(brand.trim())
}

/** fal glitch dust and the triangle element: fal brand, or explicitly requested in art direction. */
export function brandOrnamentsFor(brand: string, artDirection: string, conceptText: string): { dust: boolean; triangle: boolean } {
  const fal = isFalBrand(brand)
  const askDust = /\b(glitch|pixel)\s+dust\b|\bdust\s+(?:particles|nodes)\b/i.test(artDirection) && !/\b(?:no|without|stop adding|remove)\s+(?:the\s+)?(?:glitch\s+|pixel\s+)?dust\b/i.test(artDirection)
  const askTriangle = /\btriangle\b/i.test(artDirection)
  return {
    dust: fal || askDust,
    triangle: (fal && /triangle/i.test(conceptText)) || askTriangle
  }
}

/** Clip name without extension or keyed / transparent / alpha suffixes (pairs a keyed WebM with its source MP4). */
export function clipStem(name: string): string {
  return name
    .replace(/\.[A-Za-z0-9]{2,4}$/, '')
    .replace(/\s*\((transparent|keyed)\)\s*$/i, '')
    .replace(/[-_ ](keyed|alpha|transparent|green(screen)?)$/i, '')
    .trim()
    .toLowerCase()
}

export class MediaPipeline {
  private readonly advancing = new Map<string, Promise<void>>()
  private readonly reportedFailures = new Set<string>()
  /** Caption/VO notes for a regeneration request's completion line (keyed by run). */
  private readonly regenNotes = new Map<string, string>()
  /** Per project: why the last regenerate() started no job. */
  private readonly noJobReason = new Map<string, string>()

  constructor(private readonly deps: PipelineDeps) {}

  // -------------------------------------------------------------------------
  // Sources

  async preserveSource(projectPath: string, path: string): Promise<{ sha256: string; mime: string; relPath: string }> {
    const bytes = await readFile(path)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const ext = extname(path).toLowerCase()
    if (ext === '.svg') {
      // Only genuine, inert SVG artwork is admitted (it can ship in exports).
      const text = bytes.toString('utf8')
      if (!/<svg[\s>]/i.test(text)) throw new AppError('INVALID_INPUT', `${basename(path)} is not an SVG file`)
      if (/<script|<foreignObject|\son\w+\s*=|javascript:/i.test(text)) {
        throw new AppError('INVALID_INPUT', `${basename(path)} contains scripts or embedded HTML; export a plain SVG`)
      }
    }
    const safe = basename(path, ext).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) || 'source'
    const relPath = `sources/${sha256.slice(0, 12)}-${safe}${ext}`
    await mkdir(join(projectPath, 'sources'), { recursive: true })
    await copyFile(path, join(projectPath, relPath))
    const mime =
      ({ '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.ttf': 'font/ttf', '.otf': 'font/otf', '.psd': 'image/vnd.adobe.photoshop', '.ai': 'application/postscript', '.md': 'text/markdown', '.txt': 'text/plain' } as Record<string, string>)[ext] ?? 'application/octet-stream'
    return { sha256, mime, relPath }
  }

  // -------------------------------------------------------------------------
  // Job submission

  private endpointFamily(endpointId: string): { familyId: string; capability: string; mediaKind: 'video' | 'image' | 'audio' } {
    for (const family of this.deps.catalog.listFamilies()) {
      const endpoint = family.endpoints.find((e) => e.endpointId === endpointId)
      if (endpoint) {
        if (!family.enabled || endpoint.status !== 'active') {
          throw new AppError('INVALID_INPUT', `${endpointId} is not available in the model catalog (status ${endpoint.status}). No other model was substituted.`)
        }
        return { familyId: family.id, capability: endpoint.capability, mediaKind: family.mediaType }
      }
    }
    throw new AppError('NOT_FOUND', `${endpointId} is not in the model catalog. No other model was substituted.`)
  }

  private submit(
    projectId: string,
    opts: {
      endpointId: string
      providerInput: Record<string, unknown>
      uploads?: Array<{ payloadPath: string; revisionId: string }>
      displayName: string
      purpose: string
      target: RunTarget
    }
  ): string {
    const { store, campaign } = this.deps.context(projectId)
    const { familyId, capability, mediaKind } = this.endpointFamily(opts.endpointId)
    const effectivePrompt = typeof opts.providerInput['prompt'] === 'string' ? opts.providerInput['prompt'] : opts.target.prompt
    const job = this.deps.generation.submit({
      projectId,
      ownerType: 'campaign',
      ownerId: campaign.id,
      mediaKind,
      familyId,
      endpointId: opts.endpointId,
      capability,
      providerInput: opts.providerInput,
      uploads: opts.uploads ?? [],
      provenance: {
        promptLayers: [{ ownerType: 'campaign', ownerId: campaign.id, renderedText: effectivePrompt }],
        effectivePrompt,
        referenceRevisionIds: (opts.uploads ?? []).map((u) => u.revisionId),
        normalizedSettings: opts.providerInput
      },
      displayName: opts.displayName,
      attachToSlot: false
    })
    store.linkJob({ jobId: job.id, campaignId: campaign.id, purpose: opts.purpose, target: opts.target })
    return job.id
  }

  /** The campaign's supplied (non-generated) media with what planning needs to know. */
  suppliedAssets(projectId: string): SuppliedAsset[] {
    const { campaign, assets } = this.deps.context(projectId)
    const media = new Map(this.deps.media.listAssets(projectId).map((a) => [a.asset.id, a]))
    return assets.list(campaign.id).flatMap((row) => {
      const m = media.get(row.assetId)
      if (!m || row.source === 'generated') return []
      const rev = m.activeRevision
      return [{ assetId: row.assetId, name: row.name, role: row.role, source: row.source, mediaKind: m.asset.kind, width: rev.width ?? null, height: rev.height ?? null, durationSec: rev.durationSeconds ?? null }]
    })
  }

  /** Register a frame of a supplied clip as this run's background for one ratio family. */
  private async suppliedFrame(projectId: string, run: string, family: BgFamily, clipAssetId: string, fraction: number): Promise<void> {
    const { campaign, assets } = this.deps.context(projectId)
    const clip = this.mediaRef(projectId, clipAssetId)
    const at = Math.max(0, Math.min((clip.durationSec ?? 2) - 0.2, (clip.durationSec ?? 2) * fraction))
    const { asset } = await this.deps.media.extractFrame(projectId, clip.revisionId, Math.round(at * 100) / 100, { kind: 'campaign-supplied-frame', sourceAssetId: clipAssetId, sourceRevisionId: clip.revisionId, seconds: at, run })
    // Re-read after the async extraction: a newer run may have started meanwhile (the frame stays pinned to its own run).
    assets.upsert({
      assetId: asset.id,
      campaignId: campaign.id,
      role: 'background',
      slot: family,
      name: `Frame of ${assets.get(clipAssetId)?.name ?? 'your footage'} (${FAMILY_ASPECT[family]})`,
      source: 'generated',
      libraryAssetId: null,
      libraryRevisionId: null,
      jobId: null,
      meta: { run, purpose: `bg:${family}:supplied`, derivedFrom: clipAssetId, seconds: at }
    })
  }

  /** A mid-clip frame of the user's footage, kept as this run's style reference. */
  private async styleFrame(projectId: string, run: string, clipAssetId: string): Promise<string | null> {
    try {
      const { campaign, assets } = this.deps.context(projectId)
      const clip = this.mediaRef(projectId, clipAssetId)
      const at = Math.round(((clip.durationSec ?? 2) * 0.5) * 100) / 100
      const { asset } = await this.deps.media.extractFrame(projectId, clip.revisionId, at, { kind: 'campaign-style-frame', sourceAssetId: clipAssetId, sourceRevisionId: clip.revisionId, seconds: at, run })
      assets.upsert({ assetId: asset.id, campaignId: campaign.id, role: 'reference', slot: null, name: `Style frame of ${assets.get(clipAssetId)?.name ?? 'your footage'}`, source: 'generated', libraryAssetId: null, libraryRevisionId: null, jobId: null, meta: { run, purpose: 'style-ref', derivedFrom: clipAssetId, seconds: at } })
      return asset.id
    } catch (error) {
      this.deps.logger.warn('Style frame extraction failed', { error: String(error) })
      return null
    }
  }

  /** `direction`: the user's chat direction for a redesign (reaches the design call only). */
  async startMasterRun(projectId: string, concept: Concept, opts: { direction?: string; only?: 'still' | 'motion' | null } = {}): Promise<string[]> {
    const { campaign } = this.deps.context(projectId)
    const brief = campaign.brief
    const presets = brief.channels.flatMap((c) => c.presetIds).map((id) => findPreset(id)).filter((p) => p !== undefined)
    const stillFamilies = new Set<BgFamily>(['square'])
    const videoFamilies = new Set<BgFamily>()
    for (const p of presets) {
      const fam = bgFamilyOf(ratioClassOf(p.width, p.height))
      if (p.kinds.includes('static')) stillFamilies.add(fam)
      if (p.kinds.includes('video')) videoFamilies.add(fam)
    }
    const wantsVideo = brief.wantsVideo !== false && (brief.wantsVideo === true || videoFamilies.size > 0 || !!concept.voScript)
    if (wantsVideo && videoFamilies.size === 0) videoFamilies.add('tall')
    const motionFamily: BgFamily | null = wantsVideo ? (videoFamilies.has('tall') ? 'tall' : [...videoFamilies][0]!) : null
    const words = concept.voScript.split(/\s+/).filter(Boolean).length
    const requested = brief.videoDurationsSec[0]
    const duration = Math.round(Math.min(15, Math.max(5, requested ?? (words ? words / 2.3 + 2.5 : 10))))
    const run = randomUUID()
    const supplied = this.suppliedAssets(projectId)
    const plan = planSuppliedMedia({ concept, artDirection: brief.artDirection, assets: supplied, wantsVideo })
    const art = detokenize(brief.artDirection.trim(), supplied)
    const bgPrompt = detokenize(concept.mediaPlan.find((m) => m.role === 'background')?.prompt || concept.compositionIdea, supplied)
    const wantsVo = wantsVideo && !!concept.voScript.trim() && brief.sound.voiceover !== false
    const wantsMusic = wantsVideo && !!concept.musicDirection.trim() && brief.sound.music !== false
    const wantsSfx = wantsVideo && !!concept.sfxDirection.trim() && brief.sound.sfx !== false
    const suppliedFootage = wantsVideo && plan.footage !== null && plan.footage.length > 0
    let montage: Array<{ subject: string; prompt: string; index: number }> =
      wantsVideo && !suppliedFootage ? concept.montage.slice(0, 8).map((m, index) => ({ ...m, index })) : []
    const bgFamilies = [...new Set<BgFamily>([...stillFamilies, ...videoFamilies])]
    // Backgrounds come from the user's own media when the plan says so (frames of
    // a clip or a supplied image); otherwise they are generated in the user's style.
    // When the client asked for their footage, stills show it too (a real frame is their art style).
    const suppliedBg = plan.background ?? (suppliedFootage && (artDirectionWantsSuppliedFootage(brief.artDirection) || concept.mediaPlan.find((m) => m.role === 'background')?.source !== 'generate')
      ? { assetId: plan.footage![0]!, kind: 'video-frame' as const }
      : null)

    // HyperFrames design first (plan 2026-10-01 §4): the layout decides the
    // plates' copy zones, which montage shots are used and whether the plate moves.
    let design: GeneratedDesign | null = null
    let videoDuration = duration
    if (this.deps.designCall) {
      design = await this.designFor(projectId, run, concept, {
        families: bgFamilies,
        motionFamily,
        duration,
        plateSource: suppliedBg ? (suppliedBg.kind === 'image' ? 'supplied-image' : 'supplied-frames') : 'generate',
        montage,
        supplied,
        plan,
        suppliedFootage,
        audio: { vo: wantsVo, music: wantsMusic, sfx: wantsSfx, captions: wantsVo && brief.sound.captions !== false && !wantsEndCardTextOnly(`${brief.artDirection}\n${opts.direction ?? ''}`) },
        ...(opts.direction ? { direction: opts.direction } : {})
      })
      // Requested length is binding; otherwise the designer's timing (5–15 s) sets VO/music budgets.
      videoDuration = requested ? duration : Math.round(Math.min(15, Math.max(5, design.design.duration)))
      if (Math.abs(design.design.duration - videoDuration) > 0.05) design = { ...design, design: retimeDesign(design.design, videoDuration) }
      const used = new Set(design.montageUsed)
      montage = montage.filter((m) => used.has(m.index + 1))
      await this.saveDesign(projectId, run, concept, design)
    }
    const usesPlate = design ? design.usesPlate : true
    const skipFootage = design ? !usesPlate || design.plateMotion !== 'h3' : false
    const planned = [
      ...(suppliedBg || !usesPlate ? [] : bgFamilies.map((f) => `bg:${f}`)),
      ...[...videoFamilies].flatMap((f) => montage.map((m) => `montage:${f}:${m.index}`)),
      ...(wantsVideo && !suppliedFootage && !skipFootage ? [...videoFamilies].map((f) => `footage:${f}`) : []),
      ...(wantsVo ? ['vo'] : []),
      ...(wantsMusic ? ['music'] : []),
      ...(wantsSfx ? ['sfx'] : [])
    ]
    const base = {
      run,
      conceptId: concept.id,
      duration: videoDuration,
      stillFamilies: [...stillFamilies],
      videoFamilies: [...videoFamilies],
      motionFamily,
      targets: null,
      planned,
      footageSource: suppliedFootage ? ('supplied' as const) : ('generate' as const),
      suppliedClips: suppliedFootage ? plan.footage! : [],
      characters: plan.characters,
      logoAssetId: plan.logo,
      logoPosition: plan.logoPosition,
      styleRefs: suppliedBg ? [] : plan.styleRefs,
      backgroundAssetId: suppliedBg?.kind === 'image' ? suppliedBg.assetId : null,
      brandOrnaments: brandOrnamentsFor(brief.brand, brief.artDirection, `${concept.compositionIdea} ${concept.hook} ${brief.message}`),
      design: design !== null,
      redesignOnly: design !== null ? opts.only ?? null : null,
      skipFootage,
      footagePrompt: design?.footagePrompt || null,
      designInfo: design
        ? { promptVersion: design.promptVersion, model: design.model, seed: design.design.seed, mechanism: design.design.mechanism, ms: design.ms, attempts: design.attempts }
        : null
    }
    const labels: string[] = plan.notes.map((note) => note.replace(/\.$/, ''))
    if (design) labels.unshift(`design “${design.design.mechanism}” (${Math.round(design.ms / 1000)} s)`)
    if (suppliedBg) {
      if (suppliedBg.kind === 'video-frame') {
        // A different moment of the footage per ratio family (variety across formats).
        const clips = suppliedFootage ? plan.footage! : [suppliedBg.assetId]
        let i = 0
        for (const family of bgFamilies) {
          await this.suppliedFrame(projectId, run, family, clips[i % clips.length]!, [0.35, 0.55, 0.72][i % 3]!)
          i++
        }
        labels.push(`backgrounds from frames of your footage (${bgFamilies.map((f) => FAMILY_ASPECT[f]).join(', ')})`)
      } else {
        labels.push(`backgrounds from your image ${this.deps.context(projectId).assets.get(suppliedBg.assetId)?.name ?? ''}`.trim())
      }
    } else {
      // The user's own footage is the truest style reference (their game / product look).
      if (suppliedFootage) {
        const frame = await this.styleFrame(projectId, run, plan.footage![0]!)
        if (frame) base.styleRefs = [frame, ...base.styleRefs.filter((id) => id !== frame)].slice(0, 3)
      }
      const refs = base.styleRefs.flatMap((assetId) => {
        try {
          return [{ payloadPath: 'image_urls[]', revisionId: this.mediaRef(projectId, assetId).revisionId }]
        } catch {
          return []
        }
      })
      for (const family of usesPlate ? bgFamilies : []) {
        // Design runs: the designer's plate brief + the copy zones of THIS
        // family's layout. Legacy runs keep the concept's spatial direction.
        const plateBrief = design?.design.plateBriefs.find((p) => p.family === family)
        const prompt = advertisingBackgroundPrompt({
          prompt: plateBrief ? detokenize(platePromptFor(plateBrief), supplied) : bgPrompt,
          artDirection: art,
          referenceGuided: refs.length > 0
        })
        this.submit(projectId, {
          // Reference-guided generation is the edit endpoint with the user's images; no silent fallback.
          endpointId: refs.length ? ENDPOINTS.imageEdit : ENDPOINTS.image,
          providerInput: { prompt, aspect_ratio: plateBrief?.aspect ?? FAMILY_ASPECT[family], resolution: '2K', output_format: 'png', num_images: 1 },
          ...(refs.length ? { uploads: refs } : {}),
          displayName: `Background ${FAMILY_ASPECT[family]}${refs.length ? ` (in your style, ${refs.length} reference${refs.length === 1 ? '' : 's'})` : ''} — ${concept.title}`,
          purpose: `bg:${family}`,
          target: { ...base, role: 'background', family, prompt }
        })
        labels.push(`${design ? 'plate' : 'background'} ${FAMILY_ASPECT[family]}${refs.length ? ' styled from your images' : ''}`)
      }
    }
    if (wantsVideo) {
      if (wantsVo) {
        const voScript = (await this.deps.claimSafe?.(projectId, concept.voScript.trim(), 'voiceover script')) ?? concept.voScript.trim()
        const direction = `${concept.voDirection || 'Confident, warm, clear commercial read.'}${art ? ` Match the campaign's art direction: ${art.slice(0, 300)}` : ''}`
        this.submit(projectId, {
          endpointId: ENDPOINTS.vo,
          // Spoken copy and delivery direction stay separate (spec §2).
          providerInput: {
            prompt: voScript,
            // The time budget travels with the direction so the read fits the spot uncut.
            style_instructions: `${direction} Keep the complete read under ${Math.max(3, videoDuration - 2)} seconds.`,
            voice: voiceFor(concept.voDirection)
          },
          displayName: `Voiceover — ${concept.title}`,
          purpose: 'vo',
          target: { ...base, role: 'vo', family: null, prompt: voScript }
        })
        labels.push('voiceover (Gemini 3.8 Flash TTS)')
      }
      if (wantsMusic) {
        this.submit(projectId, {
          endpointId: ENDPOINTS.music,
          providerInput: { prompt: concept.musicDirection, music_length_ms: videoDuration * 1000, force_instrumental: true, output_format: 'mp3_44100_192' },
          displayName: `Music — ${concept.title}`,
          purpose: 'music',
          target: { ...base, role: 'music', family: null, prompt: concept.musicDirection }
        })
        labels.push('music')
      }
      if (wantsSfx) {
        this.submit(projectId, {
          endpointId: ENDPOINTS.sfx,
          providerInput: { text: concept.sfxDirection, duration_seconds: 2, prompt_influence: 0.5 },
          displayName: `Sound effect — ${concept.title}`,
          purpose: 'sfx',
          target: { ...base, role: 'sfx', family: null, prompt: concept.sfxDirection }
        })
        labels.push('sound effect')
      }
      for (const family of videoFamilies) {
        montage.forEach(({ index, ...shot }, k) => {
          const sequence = {
            index: k,
            total: montage.length,
            idea: [concept.hook, concept.message].filter((x) => x.trim()).join(' — ') || concept.title,
            look: `${bgPrompt.slice(0, 400)}${concept.palette ? ` Palette: background ${concept.palette.background}, accent ${concept.palette.accent}.` : ""}`,
            subjects: montage.map((m) => m.subject)
          }
          const prompt = advertisingMotionPrompt({ prompt: detokenize(shot.prompt, supplied), artDirection: art, montage: true, sequence })
          this.submit(projectId, {
            endpointId: ENDPOINTS.montage,
            providerInput: { prompt, duration: 5, resolution: '1080P', aspect_ratio: FAMILY_ASPECT[family], prompt_expansion_mode: 'balanced' },
            displayName: `Montage ${k + 1}/${montage.length} ${FAMILY_ASPECT[family]} — ${shot.subject}`,
            purpose: `montage:${family}:${index}`,
            target: { ...base, role: 'montage', family, index, subject: shot.subject, prompt }
          })
        })
      }
      if (montage.length) labels.push(`${montage.length} H3 Max montage shots per video ratio (${montage.map((m) => m.subject).join(', ')})`)
      if (!suppliedFootage && !skipFootage) labels.push(`H3 Max footage (${[...videoFamilies].map((f) => FAMILY_ASPECT[f]).join(', ')}) once ${design ? 'plates' : 'backgrounds'} are ready`)
    }
    // Everything came from the user's media (no provider job to wait for): assemble now.
    if (planned.length === 0) await this.buildMasters(projectId, run, runTargetSchema.parse({ ...base, role: 'background', family: null, prompt: 'supplied media' }))
    return labels
  }

  // -------------------------------------------------------------------------
  // HyperFrames design (campaign-design-v1)

  private designPath(projectId: string, run: string): string {
    return join(this.deps.context(projectId).projectPath, 'designs', `${run}.json`)
  }

  private async saveDesign(projectId: string, run: string, concept: Concept, design: GeneratedDesign): Promise<void> {
    const dir = join(this.deps.context(projectId).projectPath, 'designs')
    await mkdir(dir, { recursive: true })
    // Immutable per run: the design call's full provenance next to the result.
    await writeFile(
      this.designPath(projectId, run),
      JSON.stringify({ run, conceptId: concept.id, lineageId: concept.lineageId ?? concept.id, createdAt: new Date().toISOString(), ...design }, null, 2),
      { flag: 'wx' }
    )
  }

  async loadDesign(projectId: string, run: string): Promise<(GeneratedDesign & { conceptId: string }) | null> {
    try {
      return JSON.parse(await readFile(this.designPath(projectId, run), 'utf8')) as GeneratedDesign & { conceptId: string }
    } catch {
      return null
    }
  }

  /** Mechanisms + layout summaries of earlier design runs of this concept (any version). */
  private async previousDesigns(projectId: string, concept: Concept): Promise<PreviousDesignSummary[]> {
    const dir = join(this.deps.context(projectId).projectPath, 'designs')
    let files: string[] = []
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith('.json'))
    } catch {
      return []
    }
    const lineage = concept.lineageId ?? concept.id
    const rows: Array<{ at: string; summary: PreviousDesignSummary }> = []
    for (const file of files) {
      try {
        const d = JSON.parse(await readFile(join(dir, file), 'utf8')) as GeneratedDesign & { conceptId: string; lineageId?: string; createdAt: string }
        if (d.conceptId !== concept.id && d.lineageId !== lineage) continue
        rows.push({ at: d.createdAt, summary: { mechanism: d.llm.mechanism, summary: summarizeDesign(d.llm) } })
      } catch {
        // unreadable design file: ignore
      }
    }
    return rows.sort((a, b) => a.at.localeCompare(b.at)).slice(-6).map((r) => r.summary)
  }

  /** Supplied assets the designer can place, keyed by slug. */
  private designAssets(projectId: string, plan: ReturnType<typeof planSuppliedMedia>, supplied: SuppliedAsset[], suppliedFootage: boolean): DesignAssetSlot[] {
    const { campaign, assets } = this.deps.context(projectId)
    const slots: DesignAssetSlot[] = []
    const add = (role: DesignAssetSlot['role'], assetId: string, name: string, note?: string) => {
      let ref
      try {
        ref = this.mediaRef(projectId, assetId)
      } catch {
        return
      }
      const n = slots.filter((x) => x.role === role).length + 1
      slots.push({ key: `${role}-${n}`, role, name, revisionId: ref.revisionId, width: ref.width, height: ref.height, durationSec: ref.durationSec, ...(note ? { note } : {}) })
    }
    // Logos: the named one first; the designer picks the version that contrasts.
    const logos = assets.list(campaign.id).filter((a) => a.role === 'logo')
    const ordered = plan.logo ? [...logos.filter((l) => l.assetId === plan.logo), ...logos.filter((l) => l.assetId !== plan.logo)] : logos
    for (const l of ordered.slice(0, 4)) add('logo', l.assetId, l.name, l.assetId === plan.logo ? `the logo the client named${plan.logoPosition ? `, wanted ${plan.logoPosition}` : ''}` : undefined)
    for (const c of plan.characters) {
      if (assets.get(c.assetId)?.role === 'logo') continue
      add('character', c.assetId, assets.get(c.assetId)?.name ?? 'Character', `client wants it ${c.position}${c.motion !== 'none' ? `, ${c.motion === 'idle' ? 'gently idling' : 'popping in'}` : ''}`)
    }
    for (const a of supplied) {
      if (a.mediaKind !== 'image' || slots.some((s) => s.name === a.name)) continue
      if (a.role === 'character') add('character', a.assetId, a.name)
      else if (a.role === 'product') add('image', a.assetId, a.name, 'product image')
    }
    if (suppliedFootage) for (const id of plan.footage ?? []) add('clip', id, assets.get(id)?.name ?? 'Your clip')
    return slots
  }

  private async designFor(
    projectId: string,
    run: string,
    concept: Concept,
    opts: {
      families: BgFamily[]
      motionFamily: BgFamily | null
      duration: number
      plateSource: DesignRequest['plateSource']
      montage: Array<{ subject: string }>
      supplied: SuppliedAsset[]
      plan: ReturnType<typeof planSuppliedMedia>
      suppliedFootage: boolean
      audio: DesignRequest['audio']
      /** Chat redesign direction ("try a completely different layout…"). */
      direction?: string
    }
  ): Promise<GeneratedDesign> {
    const { campaign } = this.deps.context(projectId)
    const brief = campaign.brief
    const fonts = this.deps.brandFonts(projectId)
    const direction = fontsFromDirection(brief.artDirection, fonts.map((f) => f.family))
    const palette = concept.palette ?? (isFalBrand(brief.brand) ? FAL_PALETTE : null)
    const req: DesignRequest = {
      brief,
      concept,
      fonts: fonts.flatMap((f) => (f.libraryRevisionId ? [{ family: f.family, revisionId: f.libraryRevisionId, style: f.style ?? 'normal', weight: f.weight ?? '400' }] : [])),
      fontDirection: direction,
      assets: this.designAssets(projectId, opts.plan, opts.supplied, opts.suppliedFootage),
      families: opts.families,
      motionFamily: opts.motionFamily,
      duration: opts.duration,
      plateSource: opts.plateSource,
      montage: opts.montage,
      audio: opts.audio,
      isFal: isFalBrand(brief.brand),
      dust: brandOrnamentsFor(brief.brand, brief.artDirection, `${concept.compositionIdea} ${concept.hook} ${brief.message}`).dust,
      endCardTextOnly: wantsEndCardTextOnly(`${brief.artDirection}\n${opts.direction ?? ''}`),
      palette,
      previous: await this.previousDesigns(projectId, concept),
      seed: parseInt(createHash('sha256').update(run).digest('hex').slice(0, 7), 16),
      artDirection: [
        detokenize(brief.artDirection.trim(), opts.supplied),
        opts.direction ? `The client asked in chat for a NEW design of this concept — follow this direction over the earlier layouts: ${opts.direction.trim()}` : ''
      ].filter(Boolean).join('\n\n')
    }
    const design = await generateDesign(this.deps.designCall!, req)
    this.deps.logger.info('Campaign design generated', { run, mechanism: design.design.mechanism, ms: design.ms, attempts: design.attempts, warnings: design.warnings.length })
    return design
  }

  /** Media for a design run, per family, from this run's assets. */
  private designMedia(projectId: string, run: string, target: z.infer<typeof runTargetSchema>): AssembleMedia {
    const media: AssembleMedia = { plate: {}, footage: {}, montage: {} }
    const families: BgFamily[] = ['square', 'tall', 'landscape']
    const heroClip = this.suppliedClips(projectId, target).sort((a, b) => b.mediaDuration - a.mediaDuration)[0]
    for (const family of families) {
      // A supplied background image, else this run's own plate (generated, or a frame of the client's clip).
      const own = this.latestAsset(projectId, 'background', family, run)
      const plate = target.backgroundAssetId ? this.safeRef(projectId, target.backgroundAssetId) : own?.meta['run'] === run ? own : undefined
      if (plate) media.plate[family] = plate.revisionId
      if (target.footageSource === 'supplied' && heroClip) media.footage[family] = heroClip.media.revisionId
      else {
        const footage = this.latestAsset(projectId, 'footage', family, run)
        if (footage && footage.meta['run'] === run) media.footage[family] = footage.revisionId
      }
      for (const clip of this.montageClips(projectId, family, run)) media.montage[`${clip.index + 1}-${family}`] = clip.media.revisionId
    }
    return media
  }

  /** Caption cues relative to the VO start (script words, Scribe timings). */
  private designCues(projectId: string, run: string): CaptionCue[] {
    const vo = this.latestAsset(projectId, 'vo', null, run)
    const words = z.array(scribeWordSchema).safeParse(vo?.meta['words'])
    if (!vo || !words.success || words.data.length === 0) return []
    const { store, campaign } = this.deps.context(projectId)
    const target = this.runTargetFor(projectId, run)
    const concept = store.listConcepts(campaign.id).find((c) => c.id === target?.conceptId)
    const fit = [...store.listJobLinks(campaign.id)].reverse().find((l) => l.purpose === 'vo-fit' && runTargetSchema.safeParse(l.target).data?.run === run)
    const script = (fit ? runTargetSchema.safeParse(fit.target).data?.prompt : undefined) ?? concept?.voScript ?? ''
    const fal = campaign.brief.brand.toLowerCase() === 'fal'
    return captionCues(script ? alignToScript(words.data, script) : words.data, 0).map((c) => ({
      ...c,
      text: fal ? c.text.replace(/\bFall\b/g, 'fal').replace(/\bFal\b/g, 'fal') : c.text
    }))
  }

  private designDoc(id: string, d: Deliverable, design: import('@shared/campaign/design').CampaignDesign): CampaignComposition {
    return compositionSchema.parse({
      schema: 'campaign-composition-v1',
      id,
      deliverableId: d.id,
      layoutFamily: 'design',
      output: { kind: d.kind, width: d.width, height: d.height, fps: design.fps, duration: d.kind === 'video' ? design.duration : 0, safeArea: d.rules.safeArea },
      background: design.background.color,
      layers: [],
      audio: [],
      captions: null,
      design
    })
  }

  private async buildDesignMasters(projectId: string, run: string, target: z.infer<typeof runTargetSchema>, concept: Concept): Promise<void> {
    const { store, campaign } = this.deps.context(projectId)
    const saved = await this.loadDesign(projectId, run)
    if (!saved) {
      this.deps.notify(projectId, `The design for this run is missing (designs/${run}.json), so the masters were not built. Press “Remake masters”.`, 'error')
      return
    }
    // Re-read after the async read: another completion may have built them.
    const existing = this.deps.context(projectId).store.listDeliverables(campaign.id)
    const stillDocId = `master-still-${run}`
    const motionDocId = `master-motion-${run}`
    // A scoped redesign ("redesign the motion one based on the still") never touches the other master.
    const only = target.redesignOnly
    const haveStill = only === 'motion' || existing.some((d) => d.documentId === stillDocId)
    const haveMotion = only === 'still' || existing.some((d) => d.documentId === motionDocId)
    if (haveStill && (haveMotion || !target.motionFamily)) return
    const media = this.designMedia(projectId, run, target)
    let clipNote = ''
    if (!haveStill) {
      const stillDeliverable = this.masterDeliverable(campaign.id, run, 'static', 'square', 0)
      const design = rebaseDesign(assembleStatic(saved.design, saved.only, media), 'square')
      for (const old of existing.filter((d) => d.isMaster && !d.documentId.endsWith(run) && (only !== 'still' || d.kind === 'static'))) store.removeDeliverable(old.id)
      store.addDeliverable(stillDeliverable, this.designDoc(stillDocId, stillDeliverable, design))
    }
    if (target.motionFamily && !haveMotion) {
      const family = target.motionFamily
      const audio: VideoAudio = {}
      for (const role of ['vo', 'music', 'sfx'] as const) {
        const a = this.latestAsset(projectId, role, null, run)
        if (a?.durationSec && (a.meta['run'] === run || a.meta['run'] === undefined)) audio[role] = { revisionId: a.revisionId, durationSec: a.durationSec }
      }
      // Client direction "no text until the end card": no caption burn-in and no pre-end-card text (deterministic).
      const endCardOnly = wantsEndCardTextOnly(campaign.brief.artDirection)
      const assembled = assembleVideo(saved.design, saved.only, media, {
        plateMotion: saved.plateMotion === 'h3' && (target.footageSource === 'supplied' || !target.skipFootage) ? 'h3' : saved.plateMotion === 'none' ? 'none' : 'still',
        audioPlan: saved.llm.audio,
        audio,
        cues: endCardOnly ? [] : this.designCues(projectId, run),
        tail: 1
      })
      const video = endCardOnly ? stripPreEndCardText(assembled).design : assembled
      const motionDeliverable = this.masterDeliverable(campaign.id, run, 'video', family, video.duration)
      if (only === 'motion') for (const old of existing.filter((d) => d.isMaster && d.kind === 'video' && !d.documentId.endsWith(run))) store.removeDeliverable(old.id)
      store.addDeliverable(motionDeliverable, this.designDoc(motionDocId, motionDeliverable, rebaseDesign(video, family)))
      // Supplied stills cut in the motion master become H3 Max video by default (never a slideshow of stills).
      if (target.footageSource !== 'supplied') {
        const clips = this.animateDesignClips(projectId, [motionDeliverable], { run: `regen-${run}-clips`, prompt: '', suppliedOnly: true })
        if (clips.jobs) clipNote = ` H3 Max is animating ${clips.jobs} of your still${clips.jobs === 1 ? '' : 's'} into 5-second clips (image-to-video); they replace the stills in the motion master as hard-cut video when they land.`
      }
    }
    store.setStage(campaign.id, 'masters')
    this.deps.notify(
      projectId,
      `${only ? `The new ${only === 'motion' ? 'motion' : 'still'} master is ready — design “${saved.design.mechanism}”; the ${only === 'motion' ? 'still' : 'motion'} master was left as it was` : `Masters are ready for review — design “${saved.design.mechanism}”: a square still${target.motionFamily ? ` and a ${FAMILY_ASPECT[target.motionFamily]} motion master` : ''}`}. Ask for changes in chat, then approve each exact revision. “Remake masters” designs a different one.${clipNote}`
    )
    void concept
  }

  /** 'producing' | 'produced' for the concept's latest master run, or null. */
  activeRunFor(projectId: string, conceptId: string, force = false): 'producing' | 'produced' | null {
    const { store, campaign } = this.deps.context(projectId)
    const runs = store
      .listJobLinks(campaign.id)
      .filter((l) => !l.purpose.startsWith('regen:'))
      .map((l) => ({ link: l, target: runTargetSchema.safeParse(l.target) }))
      .flatMap((x) => (x.target.success && x.target.data.conceptId === conceptId ? [{ link: x.link, run: x.target.data.run }] : []))
    const latest = latestRunOf(runs.map((r) => ({ link: r.link, target: { run: r.run } })))
    if (!latest) return null
    const deliverables = store.listDeliverables(campaign.id)
    const built = deliverables.some((d) => d.isMaster && d.documentId.endsWith(latest))
    const states = runs.filter((r) => r.run === latest).map((r) => this.jobState(projectId, r.link.jobId)?.state ?? 'failed')
    const inFlight = states.some((st) => !['succeeded', 'failed', 'cancelled'].includes(st))
    // Never double an in-flight run; a deliberate "produce again" may redo finished masters.
    if (inFlight) return 'producing'
    if (built) return force ? null : 'produced'
    // All jobs done and masters not assembled yet (assembly pending) — still producing.
    return states.length && states.every((st) => st === 'succeeded') ? 'producing' : null
  }

  /** The background image revision the targets currently show (statics: layer; videos: poster). */
  private currentBackground(projectId: string, deliverables: Deliverable[]): string | null {
    const { store } = this.deps.context(projectId)
    for (const d of [...deliverables].sort((a, b) => (a.kind === 'static' ? -1 : 1) - (b.kind === 'static' ? -1 : 1))) {
      const doc = store.getDocument(d.documentId).doc
      for (const l of doc.layers) {
        if (l.kind === 'image' && l.role === 'background') return l.media.revisionId
        if (l.kind === 'video' && l.poster) return l.poster.revisionId
      }
    }
    return null
  }

  /** Motion prompt last used for a ratio family (so re-animation keeps the move). */
  private footagePromptFor(projectId: string, family: BgFamily): string {
    const { store, campaign } = this.deps.context(projectId)
    const links = store.listJobLinks(campaign.id).filter((l) => l.purpose === `footage:${family}` || l.purpose === `regen:footage:${family}`)
    const target = runTargetSchema.safeParse(links.at(-1)?.target)
    return target.success ? target.data.prompt : 'Slow cinematic camera push-in; subtle living motion in the scene.'
  }

  async regenerate(
    projectId: string,
    role: 'background' | 'footage' | 'vo' | 'music' | 'sfx' | 'character',
    prompt: string,
    targets: string[],
    /** VO only: delivery direction and Gemini voice; the spoken script stays unless `script` is given. */
    vo: { style?: string; voice?: string; script?: string; fresh?: boolean } = {}
  ): Promise<number> {
    const { store, campaign } = this.deps.context(projectId)
    const deliverables = store.listDeliverables(campaign.id).filter((d) => targets.includes(d.id))
    const families = new Set(deliverables.map((d) => bgFamilyOf(d.ratioClass)))
    const base = { run: `regen-${randomUUID()}`, conceptId: '', duration: Math.max(5, Math.min(15, Math.round(deliverables.find((d) => d.kind === 'video')?.duration ?? 10))), stillFamilies: [], videoFamilies: [], motionFamily: null, targets, planned: [] }
    let count = 0
    this.noJobReason.delete(projectId)
    const art = detokenize(campaign.brief.artDirection.trim(), this.suppliedAssets(projectId))
    if (role === 'character') return await this.regenerateDesignCharacter(projectId, prompt, deliverables, base)
    if (role === 'background') {
      const designDocs = deliverables.filter((d) => store.getDocument(d.documentId).doc.design)
      if (designDocs.length) return this.regenerateDesignPlates(projectId, prompt, designDocs, base, art, vo.fresh ?? true)
      for (const family of families) {
        const inFamily = deliverables.filter((d) => bgFamilyOf(d.ratioClass) === family)
        const current = this.currentBackground(projectId, inFamily)
        const editPrompt = advertisingBackgroundPrompt({ prompt, artDirection: art, edit: true })
        this.submit(projectId, current
          ? {
              endpointId: ENDPOINTS.imageEdit,
              providerInput: { prompt: editPrompt, aspect_ratio: FAMILY_ASPECT[family], resolution: '2K', output_format: 'png', num_images: 1 },
              uploads: [{ payloadPath: 'image_urls[]', revisionId: current }],
              displayName: `Revised background ${FAMILY_ASPECT[family]}`,
              purpose: `regen:bg:${family}`,
              target: { ...base, role: 'background', family, prompt, targets: inFamily.map((d) => d.id) }
            }
          : {
              endpointId: ENDPOINTS.image,
              providerInput: { prompt: editPrompt, aspect_ratio: FAMILY_ASPECT[family], resolution: '2K', output_format: 'png', num_images: 1 },
              displayName: `New background ${FAMILY_ASPECT[family]}`,
              purpose: `regen:bg:${family}`,
              target: { ...base, role: 'background', family, prompt, targets: inFamily.map((d) => d.id) }
            })
        count++
      }
    } else if (role === 'footage') {
      // Design masters: animate the still clip layers (supplied or generated) with H3 Max, one job per still.
      const designVideos = deliverables.filter((d) => d.kind === 'video' && store.getDocument(d.documentId).doc.design)
      if (designVideos.length) {
        const clips = this.animateDesignClips(projectId, designVideos, { run: base.run, prompt, suppliedOnly: false })
        if (clips.jobs > 0) return clips.jobs
        this.noJobReason.set(projectId, clips.reason)
      }
      for (const family of families) {
        const still = this.latestAsset(projectId, 'background', family)
        if (!still) {
          if (!this.noJobReason.has(projectId)) this.noJobReason.set(projectId, `there is no generated ${FAMILY_ASPECT[family]} background still to animate`)
          continue
        }
        this.submit(projectId, {
          endpointId: ENDPOINTS.footage,
          providerInput: { prompt: advertisingMotionPrompt({ prompt, artDirection: art }), duration: base.duration, resolution: '1080P', prompt_expansion_mode: 'balanced' },
          uploads: [{ payloadPath: 'image_url', revisionId: still.revisionId }],
          displayName: `New H3 Max footage ${FAMILY_ASPECT[family]}`,
          purpose: `regen:footage:${family}`,
          target: { ...base, role: 'footage', family, prompt, targets: deliverables.filter((d) => d.kind === 'video' && bgFamilyOf(d.ratioClass) === family).map((d) => d.id) }
        })
        count++
      }
    } else {
      const endpointId = ENDPOINTS[role]
      const { store: st, campaign: cp } = this.deps.context(projectId)
      const concept = st.listConcepts(cp.id).find((c) => c.status === 'selected')
      // Spoken copy and delivery direction stay separate (spec §2): a "make it
      // sound like X" request changes only style/voice, never the words.
      const raw = vo.script?.trim() || concept?.voScript.trim() || prompt
      const script = role === 'vo' ? ((await this.deps.claimSafe?.(projectId, raw, 'voiceover script')) ?? raw) : raw
      const voice = vo.voice && GEMINI_VOICES.includes(vo.voice) ? vo.voice : DEFAULT_VOICE
      const providerInput =
        role === 'vo'
          ? {
              prompt: script,
              // Time budget travels with the direction so the take fits the spot uncut.
              style_instructions: `${vo.style?.trim() || prompt} Keep the complete read under ${Math.max(3, Math.floor(base.duration - 1.5))} seconds.`,
              voice
            }
          : role === 'music'
            ? { prompt, music_length_ms: base.duration * 1000, force_instrumental: true }
            : { text: prompt, duration_seconds: 2 }
      this.submit(projectId, { endpointId, providerInput, displayName: role === 'vo' ? `New voiceover (${providerInput.voice ?? ''})` : `New ${role}`, purpose: `regen:${role}`, target: { ...base, role, family: null, prompt: role === 'vo' ? script : prompt } })
      count++
    }
    return count
  }

  // -------------------------------------------------------------------------
  // Completion + advancement

  async onJobComplete(event: CompletionEvent): Promise<void> {
    const { store, campaign, assets } = this.deps.context(event.projectId)
    const link = store.listJobLinks(campaign.id).find((l) => l.jobId === event.jobId)
    if (!link) return
    const target = runTargetSchema.safeParse(link.target)
    if (!target.success) return
    if (event.state === 'succeeded' && event.resultAssetId) {
      assets.upsert({
        assetId: event.resultAssetId,
        campaignId: campaign.id,
        role: target.data.role,
        slot: target.data.role === 'montage' ? `${target.data.family}:${target.data.index}` : target.data.family,
        name: target.data.role === 'montage' ? `Montage — ${target.data.subject ?? target.data.index}` : `${target.data.role}${target.data.family ? ` ${FAMILY_ASPECT[target.data.family]}` : ''}`,
        source: 'generated',
        libraryAssetId: null,
        libraryRevisionId: null,
        jobId: event.jobId,
        // Media is pinned to the run that produced it (derivation never picks
        // up an unrelated scoped regeneration).
        meta: { run: target.data.run, purpose: link.purpose, ...(target.data.sourceRevisionId ? { sourceRevisionId: target.data.sourceRevisionId } : {}) }
      })
    }
    if (link.purpose.startsWith('regen:')) {
      if (target.data.role === 'clip') {
        await this.applyClipBatch(event.projectId, target.data, link.jobId, event.state)
      } else if (target.data.role === 'performance') {
        if (event.state === 'succeeded' && event.resultAssetId) await this.applyDesignPerformance(event.projectId, link.jobId, target.data, event.resultAssetId)
        else if (event.state === 'failed') {
          const job = this.jobState(event.projectId, event.jobId)
          this.reportOnce(event.projectId, `performance-failed:${link.jobId}`, `The talking character take failed (${job?.errorMessage ?? 'no details'}). The current character is unchanged — nothing else was substituted.`)
        }
      } else if (event.state === 'succeeded' && event.resultAssetId) await this.applyRegeneration(event.projectId, link.jobId, target.data, event.resultAssetId)
      else if (event.state === 'failed') this.deps.notify(event.projectId, `Regeneration failed (${link.purpose}). The previous version is unchanged.`, 'error')
      this.reportRegenGroup(event.projectId, target.data.run, link.jobId, event.state)
    } else {
      await this.advance(event.projectId)
    }
    this.deps.emit(event.projectId, 'jobs')
  }

  /** Serialized per project; safe to call any time (restart, completions). */
  advance(projectId: string): Promise<void> {
    const previous = this.advancing.get(projectId) ?? Promise.resolve()
    const next = previous.then(() => this.advanceOnce(projectId)).catch((error) => {
      this.deps.logger.warn('Campaign pipeline step failed', { error: String(error) })
      this.deps.notify(projectId, `Production step failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
    })
    this.advancing.set(projectId, next)
    return next
  }

  private jobState(projectId: string, jobId: string) {
    try {
      return this.deps.generation.get(projectId, jobId)
    } catch {
      return null
    }
  }

  private async advanceOnce(projectId: string): Promise<void> {
    const { store, campaign, assets } = this.deps.context(projectId)
    const links = store.listJobLinks(campaign.id).filter((l) => !l.purpose.startsWith('regen:'))
    const parsed = links
      .map((l) => ({ link: l, target: runTargetSchema.safeParse(l.target) }))
      .flatMap((x) => (x.target.success ? [{ link: x.link, target: x.target.data }] : []))
    // The current run is the one that STARTED last (every run begins with its
    // background jobs) — not whichever run owns the last link: a late
    // follow-up job for an older run must never hijack the pipeline.
    const latestRun = latestRunOf(parsed)
    const latest = latestRun ? parsed.find((p) => p.target.run === latestRun) : undefined
    if (!latest) return
    const run = latest.target.run
    const runLinks = parsed.filter((p) => p.target.run === run)
    // Retries re-link a new job to the same purpose; the newest wins.
    const byPurpose = new Map<string, (typeof runLinks)[number]>()
    for (const p of runLinks) byPurpose.set(p.link.purpose, p)

    // Generated design plates with painted letterbox bars are cropped (new
    // immutable asset) before anything uses them — footage included.
    if (latest.target.design) await this.unletterboxPlates(projectId, run, byPurpose)

    // Footage follows its background still — and the voiceover, when there is
    // one, so the H3 shot length can cover the actual speech (5–15 s).
    const voLink = byPurpose.get('vo')
    const voJob = voLink ? this.jobState(projectId, voLink.link.jobId) : null
    if (voLink && voJob && !['succeeded', 'failed', 'cancelled'].includes(voJob.state)) return
    let footageDuration = latest.target.duration
    if (voJob?.state === 'succeeded' && voJob.resultAssetId) {
      const voRef = this.mediaRef(projectId, voJob.resultAssetId)
      if (voRef.durationSec) footageDuration = Math.min(15, Math.max(5, Math.ceil(voRef.durationSec + 1.6)))
    }
    for (const family of latest.target.footageSource === 'supplied' || latest.target.skipFootage ? [] : latest.target.videoFamilies) {
      if (byPurpose.has(`footage:${family}`)) continue
      const bg = byPurpose.get(`bg:${family}`)
      const bgJob = bg ? this.jobState(projectId, bg.link.jobId) : null
      if (!bgJob || bgJob.state !== 'succeeded' || !bgJob.resultAssetId) continue
      const plateId = (assets.get(bgJob.resultAssetId)?.meta['croppedAssetId'] as string | undefined) ?? bgJob.resultAssetId
      const still = this.deps.media.listAssets(projectId).find((a) => a.asset.id === plateId)
      if (!still) continue
      const concept = store.listConcepts(campaign.id).find((c) => c.id === latest.target.conceptId)
      const art = detokenize(campaign.brief.artDirection.trim(), this.suppliedAssets(projectId))
      const prompt = advertisingMotionPrompt({
        prompt: latest.target.footagePrompt || concept?.mediaPlan.find((m) => m.role === 'footage')?.prompt || `Restrained camera movement and subject action that keep the visual proof recognizable. ${concept?.compositionIdea ?? ''}`,
        artDirection: art
      })
      this.submit(projectId, {
        endpointId: ENDPOINTS.footage,
        providerInput: { prompt, duration: footageDuration, resolution: '1080P', prompt_expansion_mode: 'balanced' },
        uploads: [{ payloadPath: 'image_url', revisionId: still.activeRevision.id }],
        displayName: `H3 Max footage ${FAMILY_ASPECT[family]} — ${concept?.title ?? 'master'}`,
        purpose: `footage:${family}`,
        target: { ...latest.target, role: 'footage', family, prompt }
      })
      this.deps.emit(projectId, 'jobs')
      return // re-entered on that job's completion
    }

    const neverSubmitted = latest.target.planned.filter((purpose) => !purpose.startsWith('footage:') && !byPurpose.has(purpose))
    if (neverSubmitted.length) {
      const key = `${run}:missing`
      if (!this.reportedFailures.has(key)) {
        this.reportedFailures.add(key)
        this.deps.notify(projectId, `Production is incomplete: ${neverSubmitted.join(', ')} never started. Press “Make the master” again — nothing else was substituted.`, 'error')
      }
      return
    }
    const states = [...byPurpose.values()].map((p) => ({ p, job: this.jobState(projectId, p.link.jobId) }))
    const failed = states.filter((s) => s.job && (s.job.state === 'failed' || s.job.state === 'cancelled'))
    for (const f of failed) {
      if (this.reportedFailures.has(f.p.link.jobId)) continue
      this.reportedFailures.add(f.p.link.jobId)
      this.deps.notify(projectId, `${f.job!.displayName} ${f.job!.state}: ${f.job!.errorMessage ?? 'no details'}. Retry it from Activity — nothing else was substituted.`, 'error')
    }
    const expectedFootage = latest.target.footageSource === 'supplied' || latest.target.skipFootage || latest.target.videoFamilies.every((f) => byPurpose.has(`footage:${f}`))
    const allDone = expectedFootage && states.every((s) => s.job?.state === 'succeeded')
    if (!allDone) return

    // VO must fit the spot uncut. One bounded fit pass: tighten the script and
    // re-voice once; if it still overruns, the spot extends (never truncates).
    const voLatest = byPurpose.get('vo-fit') ?? byPurpose.get('vo')
    const assembled = store.listDeliverables(campaign.id).some((d) => d.isMaster && d.documentId.endsWith(run))
    if (voLatest && !byPurpose.has('vo-fit') && !assembled) {
      const voJob2 = this.jobState(projectId, voLatest.link.jobId)
      const ref = voJob2?.resultAssetId ? this.mediaRef(projectId, voJob2.resultAssetId) : null
      const budget = latest.target.duration - 1.2
      if (ref?.durationSec && ref.durationSec > budget) {
        const concept = store.listConcepts(campaign.id).find((c) => c.id === latest.target.conceptId)
        if (concept) {
          const words = concept.voScript.split(/\s+/).filter(Boolean).length
          const maxWords = Math.max(6, Math.floor(words * (budget / ref.durationSec) * 0.92))
          const short = await this.deps.shortenScript(concept.voScript, maxWords, concept.voDirection)
          const script = (await this.deps.claimSafe?.(projectId, short, 'voiceover script')) ?? short
          // The LLM call took time: only act if this run is still the current one.
          const nowLinks = this.deps.context(projectId).store.listJobLinks(campaign.id)
            .map((l) => ({ link: l, target: runTargetSchema.safeParse(l.target) }))
            .flatMap((x) => (x.target.success ? [{ link: x.link, target: x.target.data }] : []))
          if (latestRunOf(nowLinks) !== run) return
          this.submit(projectId, {
            endpointId: ENDPOINTS.vo,
            providerInput: { prompt: script, style_instructions: `${concept.voDirection} Keep the complete read under ${Math.floor(budget)} seconds.`, voice: voiceFor(concept.voDirection) },
            displayName: `Voiceover (fitted to ${latest.target.duration}s) — ${concept.title}`,
            purpose: 'vo-fit',
            target: { ...voLatest.target, role: 'vo', prompt: script }
          })
          this.deps.notify(projectId, `The first voiceover ran ${ref.durationSec.toFixed(1)} s for a ${latest.target.duration} s spot, so I tightened the script to ${script.split(/\s+/).length} words and am re-voicing it once: “${script}”`)
          return // re-entered when the fitted take lands
        }
      }
    }

    // Captions from the actual VO (never uniform timing from the script).
    const vo = byPurpose.get('vo-fit') ?? byPurpose.get('vo')
    if (vo) {
      const voJob = this.jobState(projectId, vo.link.jobId)
      const row = voJob?.resultAssetId ? assets.get(voJob.resultAssetId) : null
      if (row && !Array.isArray(row.meta['words'])) {
        const words = await this.transcribe(projectId, row.assetId)
        const fresh = assets.get(row.assetId)!
        assets.setMeta(row.assetId, { ...fresh.meta, words, transcribedWith: ENDPOINTS.transcribe })
      }
    }
    await this.buildMasters(projectId, run)
  }

  /** Crop painted letterbox / pillarbox bars off this run's generated plates (once per plate). */
  private async unletterboxPlates(projectId: string, run: string, byPurpose: Map<string, { link: { jobId: string } }>): Promise<void> {
    const { assets, campaign } = this.deps.context(projectId)
    for (const [purpose, p] of byPurpose) {
      const m = /^bg:(square|tall|landscape)$/.exec(purpose)
      if (!m) continue
      const job = this.jobState(projectId, p.link.jobId)
      if (job?.state !== 'succeeded' || !job.resultAssetId) continue
      const row = assets.get(job.resultAssetId)
      if (!row || row.meta['barsChecked']) continue
      let croppedAssetId: string | null = null
      try {
        const ref = this.mediaRef(projectId, job.resultAssetId)
        const rect = letterboxCrop(ref.width, ref.height, await this.deps.media.detectBlackBorders(projectId, ref.revisionId))
        if (rect) {
          const { asset } = await this.deps.media.cropImage(projectId, ref.revisionId, rect, { kind: 'campaign-plate-unletterbox', sourceAssetId: job.resultAssetId, sourceRevisionId: ref.revisionId, rect, run })
          croppedAssetId = asset.id
          assets.upsert({
            assetId: asset.id,
            campaignId: campaign.id,
            role: 'background',
            slot: m[1]!,
            name: `${row.name} (bars cropped)`,
            source: 'generated',
            libraryAssetId: null,
            libraryRevisionId: null,
            jobId: null,
            meta: { run, purpose: `${purpose}:unletterboxed`, derivedFrom: job.resultAssetId, rect }
          })
          this.deps.logger.info('Cropped letterbox bars off a generated plate', { purpose, rect })
        }
      } catch (error) {
        this.deps.logger.warn('Letterbox check failed', { purpose, error: String(error) })
      }
      const fresh = assets.get(job.resultAssetId)
      if (fresh) assets.setMeta(job.resultAssetId, { ...fresh.meta, barsChecked: true, ...(croppedAssetId ? { croppedAssetId } : {}) })
    }
  }

  /**
   * Scribe word timings. The request id is persisted on the asset BEFORE
   * polling, so a restart resumes the known request instead of paying again.
   */
  private async transcribe(projectId: string, assetId: string): Promise<ScribeWord[]> {
    const { assets } = this.deps.context(projectId)
    const row = assets.get(assetId)
    let requestId = typeof row?.meta['transcribeRequestId'] === 'string' ? (row.meta['transcribeRequestId'] as string) : null
    if (!requestId) {
      const media = this.deps.media.listAssets(projectId).find((a) => a.asset.id === assetId)
      if (!media) throw new AppError('NOT_FOUND', 'Voiceover media missing')
      const file = this.deps.media.getRevisionFile(projectId, media.activeRevision.id)
      const url = await this.deps.adapter.uploadFile(file.absolutePath)
      requestId = (await this.deps.adapter.submit(ENDPOINTS.transcribe, { audio_url: url, diarize: false, tag_audio_events: false, language_code: 'eng', keyterms: ['fal', 'fal.ai', 'H3 Max'] })).requestId
      if (row) assets.setMeta(assetId, { ...row.meta, transcribeRequestId: requestId })
    }
    const deadline = Date.now() + 5 * 60_000
    while (true) {
      if (Date.now() > deadline) throw new AppError('CONFLICT', 'Caption transcription timed out')
      const status = await this.deps.adapter.status(ENDPOINTS.transcribe, requestId)
      if (status.phase === 'completed') break
      await new Promise((r) => setTimeout(r, 1200))
    }
    const raw = await this.deps.adapter.result(ENDPOINTS.transcribe, requestId)
    const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const data = root['data'] && typeof root['data'] === 'object' ? (root['data'] as Record<string, unknown>) : root
    const words = z.array(scribeWordSchema).safeParse(data['words'] ?? [])
    if (!words.success || words.data.length === 0) throw new AppError('INVALID_OUTPUT', 'Transcription returned no word timings')
    return words.data
  }

  // -------------------------------------------------------------------------
  // Masters

  private mediaRef(projectId: string, assetId: string): MediaRef & { durationSec: number | null } {
    const media = this.deps.media.listAssets(projectId).find((a) => a.asset.id === assetId)
    if (!media) throw new AppError('NOT_FOUND', `Media ${assetId} missing`)
    const rev = media.activeRevision
    return {
      assetId,
      revisionId: rev.id,
      width: rev.width ?? 1024,
      height: rev.height ?? 1024,
      durationSec: rev.durationSeconds ?? null
    }
  }

  latestAsset(projectId: string, role: string, family: string | null, run?: string): (MediaRef & { durationSec: number | null; meta: Record<string, unknown> }) | null {
    const { campaign, assets } = this.deps.context(projectId)
    const row = [...assets.list(campaign.id)]
      .reverse()
      .find((a) => a.role === role && (family === null || a.slot === family) && (run === undefined || a.meta['run'] === run || a.meta['run'] === undefined))
    if (!row) return null
    try {
      return { ...this.mediaRef(projectId, row.assetId), meta: row.meta }
    } catch {
      return null
    }
  }

  private get performanceMedia(): PerformanceMediaTools {
    return this.deps.performanceMedia ?? ffmpegPerformanceMedia
  }

  /** Media asset owning an exact revision (any revision, not only the active one). */
  assetForRevision(projectId: string, revisionId: string): { assetId: string; kind: string; width: number | null; height: number | null; durationSec: number | null } | null {
    for (const a of this.deps.media.listAssets(projectId)) {
      const rev = (a.revisions ?? [a.activeRevision]).find((r) => r.id === revisionId)
      if (rev) return { assetId: a.asset.id, kind: a.asset.kind, width: rev.width ?? null, height: rev.height ?? null, durationSec: rev.durationSeconds ?? null }
    }
    return null
  }

  /**
   * A video placed as an overlay (talking character) must be transparent:
   * VP9-alpha WebM is used as-is; other alpha video (ProRes 4444…) is
   * re-encoded to VP9-alpha WebM; an opaque green-screen clip is chroma-keyed
   * (same keyer as the H3 performance). Cached per source revision. A clip
   * with neither alpha nor a green screen is placed unchanged with a note.
   */
  async overlayVideo(projectId: string, revisionId: string): Promise<{ revisionId: string; width: number | null; height: number | null; note: string; converted: boolean }> {
    const src = this.assetForRevision(projectId, revisionId)
    if (!src || src.kind !== 'video') return { revisionId, width: src?.width ?? null, height: src?.height ?? null, note: '', converted: false }
    const { campaign, assets, projectPath } = this.deps.context(projectId)
    const cached = [...assets.list(campaign.id)].reverse().find((a) => a.meta['purpose'] === 'overlay-alpha' && a.meta['sourceRevisionId'] === revisionId)
    if (cached) {
      try {
        const ref = this.mediaRef(projectId, cached.assetId)
        return { revisionId: ref.revisionId, width: ref.width, height: ref.height, note: '', converted: true }
      } catch {
        // fall through and rebuild
      }
    }
    const file = this.deps.media.getRevisionFile(projectId, revisionId)
    const alpha = await this.performanceMedia.probeAlpha(file.absolutePath)
    if (alpha === 'alpha-webm') return { revisionId, width: src.width, height: src.height, note: '', converted: false }
    const name = assets.get(src.assetId)?.name ?? 'Clip'
    await mkdir(join(projectPath, 'temp'), { recursive: true })
    const dir = await mkdtemp(join(projectPath, 'temp', 'overlay-'))
    try {
      let out: { videoPath: string; width: number; height: number; durationSec: number }
      let provenance: Record<string, unknown>
      if (alpha === 'alpha-other') {
        out = await this.performanceMedia.toAlphaWebm(file.absolutePath, dir)
        provenance = { kind: 'campaign-overlay-alpha', sourceAssetId: src.assetId, sourceRevisionId: revisionId, tool: 'ffmpeg re-encode (alpha kept) → VP9 alpha WebM' }
      } else {
        try {
          const keyed = await this.performanceMedia.keyClip(file.absolutePath, dir)
          out = { videoPath: keyed.videoPath, width: keyed.width, height: keyed.height, durationSec: keyed.durationSec }
          provenance = { kind: 'campaign-overlay-alpha', sourceAssetId: src.assetId, sourceRevisionId: revisionId, tool: 'ffmpeg chromakey + edge-band despill → VP9 alpha WebM', keyColor: keyed.keyColor, crop: keyed.crop, transparentShare: keyed.transparentShare }
        } catch (error) {
          return { revisionId, width: src.width, height: src.height, converted: false, note: ` ${name} has no transparency and could not be keyed (${error instanceof Error ? error.message : String(error)}), so it is placed as it is.` }
        }
      }
      const label = `${name} (transparent)`
      const { asset } = await this.deps.media.ingestGenerated(projectId, out.videoPath, label, provenance)
      assets.upsert({ assetId: asset.id, campaignId: campaign.id, role: 'character', slot: 'overlay', name: label, source: 'generated', libraryAssetId: null, libraryRevisionId: null, jobId: null, meta: { purpose: 'overlay-alpha', sourceRevisionId: revisionId, derivedFrom: src.assetId } })
      const ref = this.mediaRef(projectId, asset.id)
      return { revisionId: ref.revisionId, width: ref.width, height: ref.height, note: alpha === 'opaque' ? ` The green screen of ${name} was keyed out.` : '', converted: true }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  /** Revision of a video asset with its audio flag (any revision, not only the active one). */
  private videoRevision(projectId: string, revisionId: string): { assetId: string; name: string; hasAudio: boolean } | null {
    for (const a of this.deps.media.listAssets(projectId)) {
      const rev = (a.revisions ?? [a.activeRevision]).find((r) => r.id === revisionId)
      if (rev && a.asset.kind === 'video') return { assetId: a.asset.id, name: a.asset.displayName || 'Clip', hasAudio: rev.hasAudio === true }
    }
    return null
  }

  /**
   * Where a placed talking clip's voice comes from: the clip itself when it
   * has an audio stream; else (a keyed / `-an` WebM) the same-named source
   * MP4 / MOV imported into this campaign, or the clip the overlay was keyed
   * from. Null = the clip is silent.
   */
  private voiceSourceFor(projectId: string, revisionId: string): { revisionId: string; name: string } | null {
    const own = this.videoRevision(projectId, revisionId)
    if (!own) return null
    if (own.hasAudio) return { revisionId, name: own.name }
    const { campaign, assets } = this.deps.context(projectId)
    const row = assets.get(own.assetId)
    const derived = typeof row?.meta['sourceRevisionId'] === 'string' ? (row.meta['sourceRevisionId'] as string) : null
    if (derived && derived !== revisionId) {
      const d = this.videoRevision(projectId, derived)
      if (d?.hasAudio) return { revisionId: derived, name: d.name }
    }
    const stem = clipStem
    const want = stem(row?.name ?? own.name)
    for (const a of [...this.deps.media.listAssets(projectId)].reverse()) {
      if (a.asset.kind !== 'video' || a.asset.id === own.assetId || !a.activeRevision.hasAudio) continue
      const c = assets.get(a.asset.id)
      if (!c || c.campaignId !== campaign.id) continue
      if (stem(c.name) === want || stem(a.asset.displayName ?? '') === want) return { revisionId: a.activeRevision.id, name: c.name }
    }
    return null
  }

  /**
   * A talking clip placed on the character layer of a VIDEO design speaks its
   * own lines, so its own voice becomes the voiceover — untouched (audio
   * extracted as-is, no TTS, stretch or processing), starting with the
   * character layer, while the video layer stays muted. Captions are re-timed
   * from Scribe word timings of that voice, or hidden when transcription
   * fails. Returns the design ops (to join the caller's ONE change set) and a
   * chat note; null when the clip has no voice to use.
   */
  async characterVoiceOps(
    projectId: string,
    design: CampaignDesign,
    clipRevisionId: string,
    layer: { id: string; start: number; trimIn?: number },
    characterName?: string
  ): Promise<{ ops: DesignOpInput[]; note: string } | null> {
    if (!(design.duration > 0)) return null
    const source = this.voiceSourceFor(projectId, clipRevisionId)
    if (!source) {
      const own = this.videoRevision(projectId, clipRevisionId)
      if (!own) return null
      const row = this.deps.context(projectId).assets.get(own.assetId)
      const base = (row?.name ?? own.name).replace(/\.[A-Za-z0-9]{2,4}$/, '')
      const src = base.replace(/[-_ ](keyed|alpha|transparent)$/i, '')
      return { ops: [], note: ` ${base} has no sound of its own, so the voiceover is unchanged${src !== base ? ` — import ${src}.mp4 (the clip it was keyed from) to use the character's own voice` : ''}.` }
    }
    const { campaign, assets, projectPath } = this.deps.context(projectId)
    let voiceAssetId = [...assets.list(campaign.id)].reverse().find((a) => a.meta['purpose'] === 'character-voice' && a.meta['sourceRevisionId'] === source.revisionId)?.assetId ?? null
    if (voiceAssetId && !this.deps.media.listAssets(projectId).some((a) => a.asset.id === voiceAssetId)) voiceAssetId = null
    // The layer's own name ("poppers" → "Poppers") reads better than a file name ("Poppers_best").
    const fromLayer = /^(character|char|overlay|clip|video)(-\d+)?$/i.test(layer.id) ? null : layer.id.replace(/[-_]\d+$/, '').replace(/[-_]+/g, ' ')
    const raw = characterName ?? (fromLayer ? fromLayer.replace(/\b\w/g, (c) => c.toUpperCase()) : source.name)
    const name = raw.replace(/\.[A-Za-z0-9]{2,4}$/, '').replace(/\s*\((transparent|keyed)\)\s*$/i, '').trim() || 'The character'
    if (!voiceAssetId) {
      await mkdir(join(projectPath, 'temp'), { recursive: true })
      const dir = await mkdtemp(join(projectPath, 'temp', 'voice-'))
      try {
        const file = this.deps.media.getRevisionFile(projectId, source.revisionId)
        const out = await this.performanceMedia.extractAudio(file.absolutePath, dir)
        if (!out) return null
        const label = `${name} voice (from the clip)`
        const { asset } = await this.deps.media.ingestGenerated(projectId, out.audioPath, label, {
          kind: 'campaign-character-voice',
          sourceRevisionId: source.revisionId,
          tool: 'ffmpeg -map 0:a:0 -c:a pcm_s16le (the clip\'s own audio, no resample / stretch / processing)'
        })
        assets.upsert({ assetId: asset.id, campaignId: campaign.id, role: 'vo', slot: 'character-voice', name: label, source: 'generated', libraryAssetId: null, libraryRevisionId: null, jobId: null, meta: { purpose: 'character-voice', sourceRevisionId: source.revisionId } })
        voiceAssetId = asset.id
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
    const ref = this.mediaRef(projectId, voiceAssetId)
    const trimIn = Math.max(0, layer.trimIn ?? 0)
    const start = Math.max(0, Math.min(layer.start, design.duration))
    const length = ref.durationSec ? Math.max(0.05, Math.min(ref.durationSec - trimIn, design.duration - start)) : undefined
    const ops: DesignOpInput[] = []
    let note = ` Using ${name}${/s$/i.test(name) ? "'" : "'s"} own voice as the voiceover so the lips match (undo restores the previous VO).`
    const captions = design.layers.filter((l) => l.role === 'caption' && l.kind === 'text')
    if (captions.length) {
      try {
        const words = await this.transcribe(projectId, voiceAssetId)
        const fresh = assets.get(voiceAssetId)
        if (fresh) assets.setMeta(voiceAssetId, { ...fresh.meta, words, transcribedWith: ENDPOINTS.transcribe })
        const fal = campaign.brief.brand.toLowerCase() === 'fal'
        const cues = captionCues(words, 0)
          .map((c) => ({ start: c.start - trimIn, end: c.end - trimIn, text: fal ? c.text.replace(/\bFal{1,2}\b/g, 'fal') : c.text }))
          .filter((c) => c.end > 0)
        const retime = cues.length ? captionRetimeOps(design, cues, start) : []
        if (retime.length) ops.push(...retime)
        else throw new Error('no words heard')
      } catch (error) {
        for (const c of captions) if (c.visible) ops.push({ op: 'setVisible', layerId: c.id, visible: false })
        note += ` Captions are hidden: the clip's speech could not be transcribed (${error instanceof Error ? error.message : String(error)}).`
      }
    }
    const track = design.audio.find((a) => a.role === 'vo')
    const audio = { revisionId: ref.revisionId, start, trimIn, ...(length !== undefined ? { duration: Math.round(length * 1000) / 1000 } : {}) }
    if (track) ops.push({ op: 'setAudio', id: track.id, audio: { ...audio, volume: track.volume > 0 ? track.volume : 1 } })
    else {
      const ids = new Set([...design.layers.map((l) => l.id), ...design.audio.map((a) => a.id)])
      let id = 'vo'
      for (let n = 2; ids.has(id); n++) id = `vo-${n}`
      ops.push({ op: 'addAudio', track: { id, role: 'vo', volume: 1, fadeIn: 0, fadeOut: 0, ...audio } })
    }
    return { ops, note }
  }

  /** Media ref (asset id, active revision, intrinsic size) for a campaign asset. */
  mediaRefFor(projectId: string, assetId: string): MediaRef {
    const ref = this.mediaRef(projectId, assetId)
    return { assetId: ref.assetId, revisionId: ref.revisionId, width: ref.width, height: ref.height }
  }

  private pickLogo(projectId: string, dark: boolean): MediaRef | undefined {
    const { campaign, assets } = this.deps.context(projectId)
    const all = assets.list(campaign.id).filter((a) => a.role === 'logo')
    // Prefer logos named after this brand/product (a game folder can hold
    // other in-world logos, e.g. an NPC's shop sign).
    const words = `${campaign.brief.brand} ${campaign.brief.product}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2)
    const named = all.filter((l) => words.some((w) => l.name.toLowerCase().replace(/[^a-z0-9]/g, '').includes(w)))
    const generic = all.filter((l) => /^(logo|lockup|wordmark)([^a-z]|$)/i.test(l.name))
    const logos = named.length ? named : generic.length ? generic : all
    const preferred = logos.find((l) => (dark ? /white|light|reverse/i : /black|dark/i).test(l.name)) ?? logos[0]
    if (!preferred) return undefined
    const ref = this.mediaRef(projectId, preferred.assetId)
    return { assetId: ref.assetId, revisionId: ref.revisionId, width: ref.width, height: ref.height, ...(preferred.libraryRevisionId ? { libraryRevisionId: preferred.libraryRevisionId } : {}) }
  }

  private fonts(projectId: string): CreativeContent['fonts'] {
    const fonts = this.deps.brandFonts(projectId)
    const direction = fontsFromDirection(this.deps.context(projectId).campaign.brief.artDirection, fonts.map((f) => f.family))
    const headline = fonts.find((f) => f.family === direction.display) ?? fonts.find((f) => /focal/i.test(f.family)) ?? fonts[0]
    const body = fonts.find((f) => f.family === direction.body) ?? fonts.find((f) => /timezone/i.test(f.family) && !/mono/i.test(f.family)) ?? headline
    return {
      headline: headline ? { family: headline.family, postscriptName: headline.weightPs(500), weight: 500 } : { family: 'Inter', postscriptName: 'Inter-Bold', weight: 700 },
      body: body ? { family: body.family, postscriptName: body.weightPs(400), weight: 400 } : { family: 'Inter', postscriptName: 'Inter-Regular', weight: 400 }
    }
  }

  private captionFont(projectId: string, fonts: CreativeContent['fonts']): CreativeContent['fonts']['body'] {
    const available = this.deps.brandFonts(projectId)
    const direction = fontsFromDirection(this.deps.context(projectId).campaign.brief.artDirection, available.map((f) => f.family))
    const selected = available.find((f) => f.family === direction.captions) ??
      (/\b(captions?|subtitles?)\b/i.test(this.deps.context(projectId).campaign.brief.artDirection) ? available.find((f) => f.family === direction.display) : undefined)
    return selected ? { family: selected.family, postscriptName: selected.weightPs(400), weight: 400 } : fonts.body
  }

  /** The persisted plan of a run (from any of its job links). */
  private runTargetFor(projectId: string, run: string): z.infer<typeof runTargetSchema> | null {
    const { store, campaign } = this.deps.context(projectId)
    for (const l of store.listJobLinks(campaign.id)) {
      const t = runTargetSchema.safeParse(l.target)
      if (t.success && t.data.run === run) return t.data
    }
    return null
  }

  private async buildMasters(projectId: string, run: string, planned?: z.infer<typeof runTargetSchema>): Promise<void> {
    const { store, campaign } = this.deps.context(projectId)
    const stillDocId = `master-still-${run}`
    const motionDocId = `master-motion-${run}`
    const existing = store.listDeliverables(campaign.id)
    const haveStill = existing.some((d) => d.documentId === stillDocId)
    const haveMotion = existing.some((d) => d.documentId === motionDocId)
    const target = planned ?? this.runTargetFor(projectId, run)
    if (!target) return
    if (haveStill && (haveMotion || !target.motionFamily)) return
    const concept = store.listConcepts(campaign.id).find((c) => c.id === target.conceptId)
    if (!concept) return
    if (target.design) return this.buildDesignMasters(projectId, run, target, concept)
    const palette = concept.palette ?? (isFalBrand(campaign.brief.brand) ? FAL_PALETTE : NEUTRAL_PALETTE)
    const dark = isDark(palette.background)
    const fonts = this.fonts(projectId)
    const logo = (target.logoAssetId ? this.safeRef(projectId, target.logoAssetId) : undefined) ?? this.pickLogo(projectId, dark)
    const ornaments = target.brandOrnaments ?? brandOrnamentsFor(campaign.brief.brand, campaign.brief.artDirection, `${concept.compositionIdea} ${concept.hook} ${campaign.brief.message}`)
    const characters = target.characters.filter((c) => c.assetId !== logo?.assetId && this.deps.context(projectId).assets.get(c.assetId)?.role !== 'logo').flatMap((c) => {
      const media = this.safeRef(projectId, c.assetId)
      return media ? [{ media, position: c.position, name: this.deps.context(projectId).assets.get(c.assetId)?.name ?? 'Character' }] : []
    })
    const heroClip = this.suppliedClips(projectId, target).sort((a, b) => b.mediaDuration - a.mediaDuration)[0]
    const content = (family: BgFamily, withFootage: boolean): CreativeContent => {
      const bgRef = target.backgroundAssetId ? this.safeRef(projectId, target.backgroundAssetId) : undefined
      const bg = bgRef ?? this.latestAsset(projectId, 'background', family, run)
      const footage = !withFootage ? null : target.footageSource === 'supplied'
        ? (heroClip ? { ...heroClip.media, durationSec: heroClip.mediaDuration } : null)
        : this.latestAsset(projectId, 'footage', family, run)
      return {
        headline: concept.headline,
        subhead: concept.subhead || undefined,
        cta: concept.cta || campaign.brief.cta || undefined,
        palette,
        fonts,
        ...(logo ? { logo } : {}),
        logoPosition: target.logoPosition,
        showGlow: isFalBrand(campaign.brief.brand) || /\bglow\b/i.test(campaign.brief.artDirection),
        showGhost: isFalBrand(campaign.brief.brand) || Boolean(fontsFromDirection(campaign.brief.artDirection, this.deps.brandFonts(projectId).map((f) => f.family)).display),
        ...(bg ? { background: stripExtra(bg) } : {}),
        ...(footage ? { footage: { media: stripExtra(footage), ...(bg ? { poster: stripExtra(bg) } : {}), mediaDuration: footage.durationSec ?? target.duration } } : {}),
        ...(characters.length ? { characters } : {}),
        // fal's vector triangle (fal brand or asked for in art direction), only
        // when the generated imagery doesn't already carry one.
        triangle:
          ornaments.triangle &&
          !concept.mediaPlan.some((m) => (m.role === 'background' || m.role === 'footage') && /triang/i.test(m.prompt)),
        // fal glitch dust is a fal brand element — never on other brands unless asked for.
        dust: ornaments.dust,
        dustSeed: parseInt(run.replace(/-/g, '').slice(0, 6), 16)
      }
    }

    // One designed arrangement per campaign run (edge / split / poster band),
    // chosen deterministically from the concept; every derived output shares it.
    const arrangement = pickArrangement({ id: concept.id, hints: `${concept.compositionIdea} ${concept.hook}` })

    // Master still — always square.
    if (!haveStill) {
      const stillDeliverable = this.masterDeliverable(campaign.id, run, 'static', 'square', 0)
      const stillDoc = buildComposition(content('square', false), this.buildTarget(stillDocId, stillDeliverable, 'square'), { arrangement })
      // A new run supersedes older masters (soft-removed; history stays).
      for (const old of existing.filter((d) => d.isMaster && !d.documentId.endsWith(run))) store.removeDeliverable(old.id)
      store.addDeliverable(stillDeliverable, stillDoc)
      this.reportHiddenCharacters(projectId, stillDoc)
    }

    if (target.motionFamily && !haveMotion) {
      const family = target.motionFamily
      const duration = this.motionDuration(projectId, target.duration, run)
      const motionDeliverable = this.masterDeliverable(campaign.id, run, 'video', family, duration)
      let doc = buildComposition(
        { ...content(family, true), audio: this.audioItems(projectId, target.duration, run), captions: this.captions(projectId, family, fonts, palette.text, run) },
        this.buildTarget(motionDocId, motionDeliverable, family === 'tall' ? 'tall' : family),
        { arrangement }
      )
      doc = compositionSchema.parse({ ...doc, output: { ...doc.output, duration } })
      // Proposed default motion (editable, replaceable by chat presets).
      // Default choreography after the HyperFrames motion doctrine: offset from
      // t=0, a different entrance and ease per element, importance-ordered.
      doc = applyOps(doc, [
        { op: 'animate', match: { roles: ['logo'] }, preset: 'popIn', start: 0.2, duration: 0.7, easing: 'spring' },
        { op: 'animate', match: { roles: ['headline'] }, preset: 'slamIn', start: 0.45, duration: 0.5, easing: 'expoOut' },
        { op: 'animate', match: { roles: ['subhead'] }, preset: 'riseIn', start: 0.95, duration: 0.6, easing: 'power3Out' },
        { op: 'animate', match: { roles: ['triangle'] }, preset: 'popIn', start: 0.3, duration: 1.0, easing: 'spring' },
        { op: 'animate', match: { roles: ['cta'] }, preset: 'popIn', start: Math.max(1.6, doc.output.duration - 3.5), duration: 0.5, easing: 'spring' },
        { op: 'animate', match: { roles: ['footage'] }, preset: 'pushIn', start: 0, duration: doc.output.duration, easing: 'sineInOut' }
      ]).doc
      // Character overlays: spring pop entrance, then a gentle idle bob (or as planned).
      doc = compositionSchema.parse({
        ...doc,
        layers: doc.layers.map((l) => {
          if (l.role !== 'character') return l
          const motion = target.characters.find((c) => characterSlot(c.position) === l.slot)?.motion ?? 'pop'
          return { ...l, tracks: overlayMotionTracks(doc, l, motion, 0.6) }
        })
      })
      doc = this.withMontage(projectId, doc, family, run, concept.beats, fonts.headline, palette.text, target)
      store.addDeliverable(motionDeliverable, doc)
      this.reportHiddenCharacters(projectId, doc)
    }
    store.setStage(campaign.id, 'masters')
    this.deps.notify(
      projectId,
      `Masters are ready for review: a square still${target.motionFamily ? ` and a ${FAMILY_ASPECT[target.motionFamily]} motion master with voiceover, music, sound effect and captions` : ''}. Ask for changes in chat, then approve each exact revision.`
    )
  }

  private safeRef(projectId: string, assetId: string): MediaRef | undefined {
    try {
      const row = this.deps.context(projectId).assets.get(assetId)
      const ref = this.mediaRef(projectId, assetId)
      return { ...stripExtra(ref), ...(row?.libraryRevisionId ? { libraryRevisionId: row.libraryRevisionId } : {}) }
    } catch {
      return undefined
    }
  }

  /** The user's own clips for a supplied-footage run, in plan order (index = montage slot). */
  private suppliedClips(projectId: string, target: { footageSource: 'generate' | 'supplied'; suppliedClips: string[] }) {
    if (target.footageSource !== 'supplied') return []
    const { assets } = this.deps.context(projectId)
    return target.suppliedClips.flatMap((assetId, index) => {
      try {
        const ref = this.mediaRef(projectId, assetId)
        return [{ index, media: stripExtra(ref), mediaDuration: ref.durationSec ?? 5, subject: assets.get(assetId)?.name ?? `Clip ${index + 1}` }]
      } catch {
        return []
      }
    })
  }

  /** Montage clips generated for this ratio family in this run, in shot order. */
  private montageClips(projectId: string, family: BgFamily, run: string) {
    const supplied = this.runTargetFor(projectId, run)
    if (supplied?.footageSource === 'supplied') return this.suppliedClips(projectId, supplied)
    const { campaign, assets } = this.deps.context(projectId)
    return assets
      .list(campaign.id)
      .filter((a) => a.role === 'montage' && a.slot?.startsWith(`${family}:`) && a.meta['run'] === run)
      .sort((a, b) => Number(a.slot!.split(':')[1]) - Number(b.slot!.split(':')[1]))
      .flatMap((a) => {
        try {
          const ref = this.mediaRef(projectId, a.assetId)
          return [{ index: Number(a.slot!.split(':')[1]), media: stripExtra(ref), mediaDuration: ref.durationSec ?? 5, subject: a.name.replace(/^Montage — /, '') }]
        } catch {
          return []
        }
      })
  }

  private withMontage(projectId: string, doc: CampaignComposition, family: BgFamily, run: string, beats: string[], font: { family: string; postscriptName: string; weight: number }, color: string, target?: z.infer<typeof runTargetSchema>): CampaignComposition {
    const supplied = target?.footageSource === 'supplied'
    const clips = supplied ? this.suppliedClips(projectId, target) : this.montageClips(projectId, family, run)
    if (!clips.length) return doc
    return applyMontage(doc, {
      clips,
      beats,
      beatStyle: { fontFamily: font.family, postscriptName: font.postscriptName, fontWeight: font.weight, color },
      // The user's own clips: readable cuts that land on the voiceover's phrases.
      ...(supplied ? { pacing: { kind: 'supplied' as const, cutPoints: (doc.captions?.segments ?? []).map((c) => c.start) } } : {})
    })
  }

  private motionDuration(projectId: string, planned: number, run: string): number {
    const vo = this.latestAsset(projectId, 'vo', null, run)
    const voEnd = vo?.durationSec ? 0.4 + vo.durationSec + 0.8 : 0
    // Never truncate or speed up speech to fit (spec §8): extend the spot instead.
    return Math.round(Math.max(planned, voEnd) * 10) / 10
  }

  private audioItems(projectId: string, planned: number, run: string): AudioItem[] {
    const duration = this.motionDuration(projectId, planned, run)
    const items: AudioItem[] = []
    const vo = this.latestAsset(projectId, 'vo', null, run)
    if (vo?.durationSec) {
      items.push({ id: 'vo', name: 'Voiceover', role: 'vo', media: { assetId: vo.assetId, revisionId: vo.revisionId, durationSec: vo.durationSec }, start: 0.4, mediaIn: 0, duration: Math.min(vo.durationSec, duration - 0.4), gainDb: 0, fadeIn: 0, fadeOut: 0, muted: false })
    }
    const music = this.latestAsset(projectId, 'music', null, run)
    if (music?.durationSec) {
      items.push({ id: 'music', name: 'Music', role: 'music', media: { assetId: music.assetId, revisionId: music.revisionId, durationSec: music.durationSec }, start: 0, mediaIn: 0, duration: Math.min(music.durationSec, duration), gainDb: vo ? -14 : -4, fadeIn: 0.3, fadeOut: 1.2, muted: false })
    }
    const sfx = this.latestAsset(projectId, 'sfx', null, run)
    if (sfx?.durationSec) {
      items.push({ id: 'sfx', name: 'Logo sound effect', role: 'sfx', media: { assetId: sfx.assetId, revisionId: sfx.revisionId, durationSec: sfx.durationSec }, start: 0.15, mediaIn: 0, duration: Math.min(sfx.durationSec, duration - 0.15), gainDb: -6, fadeIn: 0, fadeOut: 0.2, muted: false })
    }
    return items
  }

  private captions(projectId: string, family: BgFamily, fonts: CreativeContent['fonts'], color: string, run: string): Captions | null {
    const vo = this.latestAsset(projectId, 'vo', null, run)
    const words = z.array(scribeWordSchema).safeParse(vo?.meta['words'])
    if (!vo || !words.success || words.data.length === 0) return null
    const { store, campaign } = this.deps.context(projectId)
    const concept = store.listConcepts(campaign.id).find((c) => c.status === 'selected')
    const fit = [...store.listJobLinks(campaign.id)].reverse().find((l) => l.purpose === 'vo-fit' && runTargetSchema.safeParse(l.target).data?.run === run)
    const script = (fit ? runTargetSchema.safeParse(fit.target).data?.prompt : undefined) ?? concept?.voScript ?? ''
    const captionFont = this.captionFont(projectId, fonts)
    return {
      segments: captionCues(script ? alignToScript(words.data, script) : words.data, 0.4).map((c) => ({
        ...c,
        // Fallback when counts differ: the brand is never "Fall".
        text: campaign.brief.brand.toLowerCase() === 'fal' ? c.text.replace(/\bFall\b/g, 'fal').replace(/\bFal\b/g, 'fal') : c.text
      })),
      sourceAudioRevisionId: vo.revisionId,
      burnIn: true,
      style: {
        fontFamily: captionFont.family,
        postscriptName: captionFont.postscriptName,
        fontWeight: captionFont.weight,
        italic: false,
        fontSize: 0.05,
        lineHeight: 1.18,
        tracking: 0,
        align: 'center',
        color,
        uppercase: false,
        // Legibility over moving footage (semi-transparent black pill).
        background: { color: '#000000A6', paddingX: 0.022, paddingY: 0.012, radius: 0.012 }
      },
      placement: captionPlacement(family === 'tall' ? 'tall' : family)
    }
  }

  private masterDeliverable(campaignId: string, run: string, kind: 'static' | 'video', family: BgFamily, duration: number): Deliverable {
    const [width, height] = FAMILY_SIZE[kind === 'static' ? 'square' : family]
    const rules = customPreset({ platform: 'Master', placement: kind === 'static' ? 'Still master' : 'Motion master', kind, width, height })
    return {
      id: `${kind === 'static' ? 'master-still' : 'master-motion'}-${run}-d`,
      campaignId,
      label: kind === 'static' ? `Master still ${width}×${height}` : `Motion master ${width}×${height}`,
      platform: 'Master',
      placement: kind === 'static' ? 'Still master' : 'Motion master',
      presetId: null,
      rules: { ...rules, safeArea: [0.06, 0.06, 0.06, 0.06] },
      kind,
      width,
      height,
      ratioClass: ratioClassOf(width, height),
      duration,
      creativeVersion: 'A',
      isMaster: true,
      documentId: kind === 'static' ? `master-still-${run}` : `master-motion-${run}`,
      sort: kind === 'static' ? -2 : -1
    }
  }

  private buildTarget(documentId: string, d: Deliverable, cls: RatioClass): BuildTarget {
    return {
      compositionId: documentId,
      deliverableId: d.id,
      ratioClass: cls,
      output: { kind: d.kind, width: d.width, height: d.height, fps: 30, duration: d.duration, safeArea: d.rules.safeArea }
    }
  }

  // -------------------------------------------------------------------------
  // Derivation for placements

  async deriveForOutput(
    projectId: string,
    master: CampaignComposition,
    masterRevision: number,
    target: BuildTarget,
    alternate: { headline: string; subhead: string } | null
  ): Promise<CampaignComposition> {
    if (master.design) return this.deriveDesign(master, masterRevision, target, alternate)
    let doc = deriveFromMaster(master, { ...target, masterRevision })
    const family = bgFamilyOf(target.ratioClass)
    // Ratio-family media from the same production run as the approved master.
    const run = master.id.replace(/^master-(still|motion)-/, '')
    const bg = this.latestAsset(projectId, 'background', family, run)
    const footage = target.output.kind === 'video' ? this.latestAsset(projectId, 'footage', family, run) : null
    const montage = target.output.kind === 'video' ? this.montageClips(projectId, family, run) : []
    // Use the background generated for this ratio family (same prompt/look),
    // instead of an extreme crop of the master's.
    doc = compositionSchema.parse({
      ...doc,
      layers: doc.layers.map((l) => {
        if (l.kind === 'image' && l.role === 'background' && bg) return { ...l, media: stripExtra(bg) }
        if (l.kind === 'video' && l.slot?.startsWith('montage-')) {
          const clip = montage.find((c) => `montage-${c.index}` === l.slot)
          return clip ? { ...l, media: clip.media, mediaDuration: clip.mediaDuration } : l
        }
        if (l.kind === 'video' && l.role === 'footage' && footage) {
          return { ...l, media: stripExtra(footage), mediaDuration: footage.durationSec ?? l.mediaDuration, ...(bg ? { poster: stripExtra(bg) } : {}) }
        }
        return l
      }),
      captions: doc.captions ? { ...doc.captions, placement: captionPlacementFor(doc) ?? captionPlacement(target.ratioClass) } : null
    })
    if (alternate) {
      const before = doc
      doc = applyOps(doc, [
        { op: 'setText', match: { roles: ['headline'] }, text: alternate.headline },
        ...(alternate.subhead ? [{ op: 'setText' as const, match: { roles: ['subhead' as const] }, text: alternate.subhead }] : [])
      ]).doc
      // Arrangement layouts size type to the copy: re-fit for the alternate lines.
      doc = refitCopy(doc, before)
    }
    this.reportHiddenCharacters(projectId, doc)
    return doc
  }

  /**
   * Design masters: a placement keeps the master's design (with every family's
   * plates and overrides), rebased onto its nearest family (square / tall /
   * landscape) at the placement's exact pixel size. A statics placement of the
   * motion master is never built (statics derive from the still master).
   */
  private deriveDesign(
    master: CampaignComposition,
    masterRevision: number,
    target: BuildTarget,
    alternate: { headline: string; subhead: string } | null
  ): CampaignComposition {
    const family: DesignFamily = familyFor(target.output.width, target.output.height)
    let design = rebaseDesign(master.design!, family)
    design = { ...design, base: { width: target.output.width, height: target.output.height } }
    for (const f of Object.keys(design.variants) as DesignFamily[]) {
      if (f === family && design.variants[f]) design.variants[f] = { ...design.variants[f]!, width: target.output.width, height: target.output.height }
    }
    if (alternate) {
      const headlines = design.layers.filter((l) => l.role === 'headline' && l.kind === 'text')
      design = {
        ...design,
        layers: design.layers.map((l) => {
          if (l.kind !== 'text') return l
          if (l.role === 'headline') return l.id === headlines[0]?.id ? { ...l, text: alternate.headline } : { ...l, visible: false }
          if (l.role === 'subhead' && alternate.subhead) return { ...l, text: alternate.subhead }
          return l
        })
      }
    }
    // Leaderboards / billboards get a one-row banner layout of the same design.
    if (target.output.kind === 'static') design = bannerLayout(design, family, target.output)
    return compositionSchema.parse({
      ...master,
      id: target.compositionId,
      deliverableId: target.deliverableId,
      output: { ...target.output, fps: design.fps, duration: target.output.kind === 'video' ? design.duration : 0 },
      layers: [],
      audio: [],
      captions: null,
      dependsOn: { masterDocumentId: master.id, masterRevision },
      design: target.output.kind === 'video' ? design : { ...design, audio: [] }
    })
  }

  /** Tell the user (once per document) when a requested character could not be placed. */
  private reportHiddenCharacters(projectId: string, doc: CampaignComposition): void {
    for (const l of doc.layers) {
      if (l.role !== 'character' || l.visible) continue
      const key = `hidden-character:${doc.id}:${l.id}`
      if (this.reportedFailures.has(key)) continue
      this.reportedFailures.add(key)
      const where = (l.slot ?? '').replace(/^character-/, '').replace('-', ' ')
      this.deps.notify(projectId, `${l.name} didn't fit in the ${where} corner of the ${doc.output.width}×${doc.output.height} ${doc.output.kind === 'video' ? 'video' : 'still'} without covering the copy or crowding the logo, so it is hidden there. Ask in chat to place it elsewhere (e.g. "put #${l.name.replace(/\s+/g, '_')} bottom right").`)
    }
  }

  /**
   * New plates for HyperFrames design documents: one job per family the
   * targets show (their own frame + every plate brief), each with that
   * family's copy-safe zones. fresh = a new scene; otherwise an edit of the
   * current plate. Completion swaps the plate layers (and re-animates a moving
   * motion-master plate with H3) — see applyDesignRegeneration.
   */
  private regenerateDesignPlates(
    projectId: string,
    prompt: string,
    docs: Deliverable[],
    base: Omit<RunTarget, 'role' | 'family' | 'prompt'>,
    art: string,
    fresh: boolean
  ): number {
    const { store } = this.deps.context(projectId)
    const designs = docs.map((d) => ({ d, design: store.getDocument(d.documentId).doc.design! }))
    const families = new Set<BgFamily>()
    for (const { design } of designs) {
      families.add(familyFor(design.base.width, design.base.height))
      for (const p of design.plateBriefs) families.add(p.family)
    }
    const run = /^master-(?:still|motion)-(.+)$/.exec(docs[0]!.documentId)?.[1]
    const footagePrompt = (run ? this.runTargetFor(projectId, run)?.footagePrompt : null) ?? null
    let count = 0
    for (const family of families) {
      const brief = designs.flatMap(({ design }) => design.plateBriefs).find((p) => p.family === family)
      const zonesFrom = designs.find(({ design }) => familyFor(design.base.width, design.base.height) === family) ?? designs[0]!
      const copyZones = brief?.copyZones ?? copyZonesFor(zonesFrom.design, family)
      const current = designs
        .flatMap(({ design }) => design.layers)
        .filter((l) => l.kind === 'image' && l.role === 'plate' && l.src?.revisionId)
        .sort((a, b) => Number(designPlateSlot(b, family) === `plate-${family}`) - Number(designPlateSlot(a, family) === `plate-${family}`))[0]?.src?.revisionId
      const edit = !fresh && current !== undefined
      const full = advertisingBackgroundPrompt({ prompt: platePromptFor({ prompt, copyZones, family }), artDirection: art, ...(edit ? { edit: true } : {}) })
      this.submit(projectId, {
        endpointId: edit ? ENDPOINTS.imageEdit : ENDPOINTS.image,
        providerInput: { prompt: full, aspect_ratio: FAMILY_ASPECT[family], resolution: '2K', output_format: 'png', num_images: 1 },
        ...(edit ? { uploads: [{ payloadPath: 'image_urls[]', revisionId: current! }] } : {}),
        displayName: `${edit ? 'Revised' : 'New'} plate ${FAMILY_ASPECT[family]}`,
        purpose: `regen:bg:${family}`,
        target: { ...base, role: 'background', family, prompt, targets: docs.map((d) => d.id), design: true, footagePrompt, plateEdit: edit }
      })
      count++
    }
    return count
  }

  /**
   * A regeneration job landed on HyperFrames design documents: swap the new
   * media into each design as ONE undoable change set (`regen-<jobId>`, so a
   * duplicate completion is a no-op). Plates: replaceSrc on that family's plate
   * image layers; a motion master whose plate moves (H3 footage) is
   * re-animated from the new plate first (chained job, applied when it lands).
   * Audio: the track's revision (or a new track) on the video documents.
   */
  private async applyDesignRegeneration(projectId: string, jobId: string, target: RunTarget, assetId: string, targets: Deliverable[]): Promise<void> {
    const { store, campaign } = this.deps.context(projectId)
    const ref = this.mediaRef(projectId, assetId)
    // A new voiceover re-times the captions from its own Scribe word timings.
    let voCues: CaptionCue[] = []
    let cueNote = ''
    if (target.role === 'vo' && targets.some((d) => d.kind === 'video' && store.getDocument(d.documentId).doc.design?.layers.some((l) => l.role === 'caption'))) {
      try {
        const words = await this.transcribe(projectId, assetId)
        const fresh = this.deps.context(projectId).assets.get(assetId)
        if (fresh) this.deps.context(projectId).assets.setMeta(assetId, { ...fresh.meta, words, transcribedWith: ENDPOINTS.transcribe })
        const fal = campaign.brief.brand.toLowerCase() === 'fal'
        voCues = captionCues(target.prompt ? alignToScript(words, target.prompt) : words, 0).map((c) => ({ start: c.start, end: c.end, text: fal ? c.text.replace(/\bFal{1,2}\b/g, 'fal') : c.text }))
      } catch (error) {
        cueNote = ` Captions keep the previous timing (transcription failed: ${error instanceof Error ? error.message : String(error)}).`
      }
      if (this.deps.context(projectId).store.getChangeSet(`regen-${jobId}`)) return
    }
    const family = target.family ?? null
    const ops: Array<{ op: 'design'; ops: DesignOpInput[]; lenient: true; documentIds: string[] }> = []
    const touched: Deliverable[] = []
    const reanimate: Array<{ d: Deliverable; design: CampaignDesign }> = []
    for (const d of targets) {
      const design = store.getDocument(d.documentId).doc.design
      if (!design) continue
      const own = familyFor(design.base.width, design.base.height)
      const want = `plate-${family ?? own}`
      const docOps: DesignOpInput[] = []
      if (target.role === 'background') {
        for (const l of design.layers) {
          if (l.role === 'plate' && l.kind === 'image' && l.src && designPlateSlot(l, own) === want) docOps.push({ op: 'replaceSrc', layerId: l.id, revisionId: ref.revisionId })
        }
        // Provenance: later regenerations / derivations follow the NEW scene.
        if (docOps.length && family && !target.plateEdit) docOps.push({ op: 'setPlateBrief', family, prompt: target.prompt.slice(0, 4000) })
        if (d.kind === 'video' && design.layers.some((l) => l.kind === 'video' && l.role === 'footage' && designPlateSlot(l, own) === want)) reanimate.push({ d, design })
      } else if (target.role === 'footage') {
        for (const l of design.layers) {
          if (l.kind === 'video' && l.role === 'footage' && designPlateSlot(l, own) === want) docOps.push({ op: 'replaceSrc', layerId: l.id, revisionId: ref.revisionId })
        }
      } else if (d.kind === 'video' && (target.role === 'vo' || target.role === 'music' || target.role === 'sfx')) {
        const role = target.role
        const track = design.audio.find((a) => a.role === role)
        if (role === 'vo' && (ref.durationSec ?? 0) > design.duration - (track?.start ?? 0.4) + 0.05) {
          const key = `regen-long:${jobId}:${d.id}`
          if (!this.reportedFailures.has(key)) {
            this.reportedFailures.add(key)
            this.deps.notify(projectId, `The new voiceover (${ref.durationSec?.toFixed(1)} s) is longer than ${d.label} allows (${design.duration.toFixed(1)} s), so it was not applied — ask for a shorter read or a longer video. The take is kept in the asset library.`, 'error')
          }
          continue
        }
        if (role === 'vo' && voCues.length) docOps.push(...captionRetimeOps(design, voCues, track?.start ?? 0.4))
        if (track) docOps.push({ op: 'setAudio', id: track.id, audio: { revisionId: ref.revisionId } })
        else {
          const ids = new Set([...design.layers.map((l) => l.id), ...design.audio.map((a) => a.id)])
          let id: string = role
          for (let n = 2; ids.has(id); n++) id = `${role}-${n}`
          docOps.push({ op: 'addAudio', track: { id, role, revisionId: ref.revisionId, start: role === 'vo' ? 0.4 : 0, volume: role === 'music' ? (design.audio.some((a) => a.role === 'vo') ? 0.3 : 0.7) : role === 'sfx' ? 0.6 : 1, fadeIn: role === 'music' ? 0.4 : 0, fadeOut: role === 'music' ? 1.2 : 0.2 } })
        }
      }
      if (docOps.length) {
        ops.push({ op: 'design', ops: docOps, lenient: true, documentIds: [d.documentId] })
        touched.push(d)
      }
    }
    const chained = store.listJobLinks(campaign.id).some((l) => runTargetSchema.safeParse(l.target).data?.chainOf === jobId)
    if (target.role === 'background' && reanimate.length && family && !chained) {
      const prompt = target.footagePrompt || this.footagePromptFor(projectId, family)
      this.submit(projectId, {
        endpointId: ENDPOINTS.footage,
        providerInput: { prompt, duration: Math.max(5, Math.min(15, Math.round(reanimate[0]!.design.duration))), resolution: '1080P', prompt_expansion_mode: 'balanced' },
        uploads: [{ payloadPath: 'image_url', revisionId: ref.revisionId }],
        displayName: `Re-animate new plate ${FAMILY_ASPECT[family]} (H3 Max)`,
        purpose: `regen:footage:${family}`,
        target: { ...target, role: 'footage', prompt, targets: reanimate.map((r) => r.d.id), chainOf: jobId }
      })
      // No per-plate chat line: the request's single completion note is
      // posted once every job of the request (incl. this chain) has landed.
    }
    if (cueNote) this.regenNotes.set(target.run, cueNote)
    else if (target.role === 'vo' && voCues.length) this.regenNotes.set(target.run, ' Captions are re-timed to the new read.')
    if (!ops.length) return
    const noun = target.role === 'background' ? 'background' : target.role === 'vo' ? 'voiceover' : target.role
    const cs = store.applyChangeSet(
      {
        id: `regen-${jobId}`,
        campaignId: campaign.id,
        request: `New ${noun}: ${target.prompt.slice(0, 80)}`,
        scope: { kind: 'selection', deliverableIds: touched.map((d) => d.id) },
        targetIds: touched.map((d) => d.id),
        ops: ops.map((o) => compositionOpSchema.parse(o)),
        origin: 'agent'
      },
      { respectPins: false }
    )
    void cs
  }

  /** Why the last regenerate() call started no job (for an honest chat message). */
  noJobReasonFor(projectId: string): string | null {
    return this.noJobReason.get(projectId) ?? null
  }

  /**
   * H3 Max image-to-video for the still clip layers of design motion masters:
   * one 5 s job per distinct still (image layers with role footage / plate /
   * image; logos and characters excluded). A layer that is already an H3 clip
   * is re-animated from its source still. `suppliedOnly` = only the client's
   * own images (the default for a new master). All jobs share `run`; their
   * results are swapped in together as ONE change set (applyClipBatch).
   */
  private animateDesignClips(projectId: string, docs: Deliverable[], opts: { run: string; prompt: string; suppliedOnly: boolean }): { jobs: number; reason: string } {
    const { store, campaign, assets } = this.deps.context(projectId)
    if (store.listJobLinks(campaign.id).some((l) => runTargetSchema.safeParse(l.target).data?.run === opts.run)) return { jobs: 0, reason: 'these clips are already being animated' }
    const supplied = this.suppliedAssets(projectId)
    const suppliedRevs = new Set<string>()
    for (const a of supplied) {
      try {
        suppliedRevs.add(this.mediaRef(projectId, a.assetId).revisionId)
      } catch {
        /* missing media: not animatable */
      }
    }
    const stills = new Map<string, { layers: string[]; name: string }>()
    const videoDocs = docs.filter((d) => d.kind === 'video')
    for (const d of videoDocs) {
      const design = store.getDocument(d.documentId).doc.design
      if (!design) continue
      for (const l of design.layers) {
        if (!l.src?.revisionId || !['footage', 'plate', 'image'].includes(l.role)) continue
        let source: string | null = null
        if (l.kind === 'image') source = l.src.revisionId
        else if (l.kind === 'video' && !opts.suppliedOnly) {
          const row = this.assetForRevision(projectId, l.src.revisionId)
          const meta = row ? assets.get(row.assetId)?.meta : undefined
          source = typeof meta?.['sourceRevisionId'] === 'string' ? (meta['sourceRevisionId'] as string) : null
        }
        if (!source || (opts.suppliedOnly && !suppliedRevs.has(source))) continue
        const row = this.assetForRevision(projectId, source)
        if (!row || row.kind !== 'image') continue
        const entry = stills.get(source) ?? { layers: [], name: assets.get(row.assetId)?.name ?? l.id }
        entry.layers.push(l.id)
        stills.set(source, entry)
      }
    }
    if (!videoDocs.length) return { jobs: 0, reason: 'there is no motion master to animate' }
    if (!stills.size) return { jobs: 0, reason: opts.suppliedOnly ? 'the motion master shows none of your stills' : 'the motion master has no still image clips to animate (its shots are already video that the app did not make from a still)' }
    const art = detokenize(campaign.brief.artDirection.trim(), supplied)
    const motionDesign = store.getDocument(videoDocs[0]!.documentId).doc.design!
    const masterRun = /^master-(?:still|motion)-(.+)$/.exec(videoDocs[0]!.documentId)?.[1]
    const footagePrompt = (masterRun ? this.runTargetFor(projectId, masterRun)?.footagePrompt : null) ?? ''
    const family = familyFor(motionDesign.base.width, motionDesign.base.height)
    const shotLen = (layerIds: string[]) => {
      const lens = motionDesign.layers.filter((l) => layerIds.includes(l.id)).map((l) => (l.motion ? l.motion.end - l.motion.start : motionDesign.duration))
      return lens.length ? Math.max(...lens) : 5
    }
    let jobs = 0
    for (const [revisionId, { layers, name }] of stills) {
      const shot = name.replace(/^\d+\s*-\s*/, '').replace(/[-_]+/g, ' ').trim()
      const prompt = advertisingMotionPrompt({
        prompt: [
          `Animate this exact photograph into a 5-second cinematic live-action shot (${shot}). It is cut to about ${Math.max(0.5, Math.round(shotLen(layers) * 10) / 10)} s in a fast-cut edit, so the motion must read from the first frame.`,
          opts.prompt.trim(),
          footagePrompt.trim() ? `Camera/subject direction: ${footagePrompt.trim()}` : '',
          `Design idea: ${motionDesign.mechanism}.`,
          'Keep the subject exactly as in the image — same vehicle/product, shape, colour, badges, wheels and proportions, same setting and light. Real physical motion only (driving, wheels turning, light and reflections sliding, a confident camera push, track or orbit); no morphing, no new objects, no text, logos or people added.'
        ].filter(Boolean).join(' '),
        artDirection: art
      })
      this.submit(projectId, {
        endpointId: ENDPOINTS.footage,
        providerInput: { prompt, duration: 5, resolution: '1080P', prompt_expansion_mode: 'balanced' },
        uploads: [{ payloadPath: 'image_url', revisionId }],
        displayName: `H3 Max clip from your still — ${shot}`.slice(0, 120),
        purpose: `regen:clip:${revisionId}`,
        target: {
          run: opts.run, conceptId: '', duration: 5, stillFamilies: [], videoFamilies: [], motionFamily: null, planned: [],
          role: 'clip', family, prompt, targets: videoDocs.map((d) => d.id), design: true, sourceRevisionId: revisionId
        }
      })
      jobs++
    }
    this.deps.emit(projectId, 'jobs')
    return { jobs, reason: '' }
  }

  /**
   * Clip jobs of one request land one by one; when the last one is terminal,
   * every succeeded clip replaces its still's layers (kind video, same timing
   * = hard cuts at the design's cut length) as ONE change set
   * `regen-<last job>`. Failed clips keep their still and are reported.
   */
  private async applyClipBatch(projectId: string, target: z.infer<typeof runTargetSchema>, currentJobId: string, currentState: string): Promise<void> {
    const { store, campaign } = this.deps.context(projectId)
    const links = store.listJobLinks(campaign.id).filter((l) => l.purpose.startsWith('regen:clip:') && runTargetSchema.safeParse(l.target).data?.run === target.run)
    const terminal = ['succeeded', 'failed', 'cancelled']
    // Retries re-link the same purpose: the newest link per still wins.
    const byPurpose = new Map<string, (typeof links)[number]>()
    for (const l of links) byPurpose.set(l.purpose, l)
    const latest = [...byPurpose.values()].map((l) => ({ l, job: l.jobId === currentJobId ? { state: currentState, resultAssetId: this.jobState(projectId, l.jobId)?.resultAssetId ?? null } : this.jobState(projectId, l.jobId) }))
    if (latest.some((x) => !x.job || !terminal.includes(x.job.state))) return
    if (links.some((l) => store.getChangeSet(`regen-${l.jobId}`))) return
    const swaps = new Map<string, string>()
    const failed: string[] = []
    for (const { l, job } of latest) {
      const t = runTargetSchema.parse(l.target)
      if (job!.state === 'succeeded' && job!.resultAssetId && t.sourceRevisionId) swaps.set(t.sourceRevisionId, this.mediaRef(projectId, job!.resultAssetId).revisionId)
      else failed.push(this.jobState(projectId, l.jobId)?.errorMessage ?? job!.state)
    }
    if (failed.length) this.reportOnce(projectId, `clips-failed:${target.run}`, `${failed.length} of ${latest.length} H3 Max clips did not land (${[...new Set(failed)].slice(0, 2).join('; ')}); those shots keep the still. Ask again to retry them.`)
    if (!swaps.size) return
    const ops: Array<{ op: 'design'; ops: DesignOpInput[]; lenient: true; documentIds: string[] }> = []
    const touched: Deliverable[] = []
    const deliverables = store.listDeliverables(campaign.id).filter((d) => (target.targets ?? []).includes(d.id))
    for (const d of deliverables) {
      const design = store.getDocument(d.documentId).doc.design
      if (!design) continue
      const docOps: DesignOpInput[] = []
      for (const l of design.layers) {
        if (!l.src?.revisionId || !['footage', 'plate', 'image'].includes(l.role)) continue
        let source: string | undefined = l.kind === 'image' ? l.src.revisionId : undefined
        if (l.kind === 'video') {
          const row = this.assetForRevision(projectId, l.src.revisionId)
          const meta = row ? this.deps.context(projectId).assets.get(row.assetId)?.meta : undefined
          source = typeof meta?.['sourceRevisionId'] === 'string' ? (meta['sourceRevisionId'] as string) : undefined
        }
        const video = source ? swaps.get(source) : undefined
        if (video && video !== l.src.revisionId) docOps.push({ op: 'setLayerMedia', layerId: l.id, kind: 'video', revisionId: video })
      }
      if (docOps.length) {
        ops.push({ op: 'design', ops: docOps, lenient: true, documentIds: [d.documentId] })
        touched.push(d)
      }
    }
    if (!ops.length) return
    store.applyChangeSet(
      {
        id: `regen-${currentJobId}`,
        campaignId: campaign.id,
        request: `H3 Max clips from ${swaps.size} still${swaps.size === 1 ? '' : 's'}`,
        scope: { kind: 'selection', deliverableIds: touched.map((d) => d.id) },
        targetIds: touched.map((d) => d.id),
        ops: ops.map((o) => compositionOpSchema.parse(o)),
        origin: 'agent'
      },
      { respectPins: false }
    )
    this.regenNotes.set(target.run, ` ${swaps.size} shot${swaps.size === 1 ? '' : 's'} now play H3 Max video (5 s clips cut to the design's shot lengths, hard cuts).`)
  }

  private reportOnce(projectId: string, key: string, text: string): void {
    if (this.reportedFailures.has(key)) return
    this.reportedFailures.add(key)
    this.deps.notify(projectId, text, 'error')
  }

  /** The words the character speaks: the VO track's own script (its job prompt), else the concept's. */
  private spokenScriptFor(projectId: string, voAssetId: string | null): string {
    const { store, campaign, assets } = this.deps.context(projectId)
    const row = voAssetId ? assets.get(voAssetId) : undefined
    const link = row?.jobId ? store.listJobLinks(campaign.id).find((l) => l.jobId === row.jobId) : undefined
    const fromJob = link ? runTargetSchema.safeParse(link.target).data?.prompt : undefined
    return (fromJob?.trim() || store.listConcepts(campaign.id).find((c) => c.status === 'selected')?.voScript || '').trim()
  }

  /**
   * Chat "animate / make the character talk" on HyperFrames design masters:
   * the character art on a #00FF00 plate → H3 Max reference-to-video speaks
   * the campaign lines (the VO take as voice reference, no lip-sync model) →
   * keyed locally to a VP9-alpha WebM → the motion master's character layer
   * becomes that muted, transparent video (applyDesignPerformance). Stills
   * keep the image; the VO track and captions are unchanged.
   */
  private async regenerateDesignCharacter(projectId: string, revision: string, deliverables: Deliverable[], base: Omit<RunTarget, 'role' | 'family' | 'prompt'>, retryOf?: z.infer<typeof runTargetSchema>): Promise<number> {
    const { store, campaign, assets, projectPath } = this.deps.context(projectId)
    const videos = deliverables.filter((d) => d.kind === 'video' && store.getDocument(d.documentId).doc.design)
    const design = videos[0] ? store.getDocument(videos[0].documentId).doc.design : undefined
    const layer = design?.layers.find((l) => l.role === 'character' && (l.kind === 'image' || l.kind === 'video') && l.src?.revisionId)
    if (!design || !layer?.src?.revisionId) {
      this.deps.notify(projectId, 'There is no character on the motion master to animate. Place one first (e.g. “put #YourCharacter bottom left”).', 'error')
      return 0
    }
    // The character art: the image itself, or (already a video) the art it was made from.
    let sourceAssetId = retryOf?.characterAssetId ?? this.assetForRevision(projectId, layer.src.revisionId)?.assetId ?? null
    const row = sourceAssetId ? assets.get(sourceAssetId) : undefined
    if (row && typeof row.meta['derivedFrom'] === 'string') sourceAssetId = row.meta['derivedFrom'] as string
    if (!sourceAssetId || this.assetForRevision(projectId, this.mediaRef(projectId, sourceAssetId).revisionId)?.kind !== 'image') {
      this.deps.notify(projectId, 'The character on the motion master is not an image, so H3 Max has no character art to animate. Place the character image first.', 'error')
      return 0
    }
    const voTrack = design.audio.find((a) => a.role === 'vo')
    const voAssetId = retryOf?.voAssetId ?? (voTrack ? this.assetForRevision(projectId, voTrack.revisionId)?.assetId ?? null : null)
    const voDur = voAssetId ? this.mediaRef(projectId, voAssetId).durationSec : null
    const script = this.spokenScriptFor(projectId, voAssetId)
    if (!script) {
      this.deps.notify(projectId, 'There are no voiceover lines for the character to speak yet.', 'error')
      return 0
    }
    const characterName = assets.get(sourceAssetId)?.name ?? 'Character'
    let plate = retryOf?.plateAssetId ?? [...assets.list(campaign.id)].reverse().find((a) => a.meta['purpose'] === 'performance-plate' && a.meta['derivedFrom'] === sourceAssetId)?.assetId ?? null
    if (!plate) {
      await mkdir(join(projectPath, 'temp'), { recursive: true })
      const dir = await mkdtemp(join(projectPath, 'temp', 'plate-'))
      try {
        const art = this.mediaRef(projectId, sourceAssetId)
        const file = this.deps.media.getRevisionFile(projectId, art.revisionId)
        const made = await this.performanceMedia.makePlate(file.absolutePath, dir)
        const { asset } = await this.deps.media.ingestGenerated(projectId, made.path, `${characterName} on green screen`, {
          kind: 'campaign-performance-plate', sourceAssetId, sourceRevisionId: art.revisionId, canvas: [made.width, made.height], background: '#00FF00', tool: 'ffmpeg (alpha trim + overlay on solid #00FF00)'
        })
        assets.upsert({ assetId: asset.id, campaignId: campaign.id, role: 'reference', slot: null, name: `${characterName} on green screen`, source: 'generated', libraryAssetId: null, libraryRevisionId: null, jobId: null, meta: { purpose: 'performance-plate', derivedFrom: sourceAssetId } })
        plate = asset.id
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
    const plateRef = this.mediaRef(projectId, plate)
    // Voice reference only from a real voiceover take (never music / a stand-in tone).
    const voice = voAssetId && assets.get(voAssetId)?.role === 'vo' && (voDur ?? 0) >= VOICE_REFERENCE_MIN_SEC && (voDur ?? 0) <= 15 ? this.mediaRef(projectId, voAssetId) : null
    const concept = store.listConcepts(campaign.id).find((c) => c.status === 'selected')
    const prompt = performancePrompt({ lines: script, delivery: concept?.voDirection ?? '', voiceReference: voice !== null, ...(revision.trim() ? { revision } : {}) })
    const duration = Math.max(5, Math.min(performanceDuration(voDur, script), Math.floor(design.duration) || 10))
    this.submit(projectId, {
      endpointId: ENDPOINTS.performance,
      providerInput: { prompt, duration, resolution: '1080P', prompt_expansion_mode: 'disabled' },
      uploads: [
        { payloadPath: 'image_url', revisionId: plateRef.revisionId },
        { payloadPath: 'reference_image_urls[]', revisionId: plateRef.revisionId },
        ...(voice ? [{ payloadPath: 'reference_audio_urls[]', revisionId: voice.revisionId }] : [])
      ],
      displayName: `Talking ${characterName} (H3 Max, green screen)`,
      purpose: 'regen:performance',
      target: { ...base, role: 'performance', family: null, prompt: revision, targets: videos.map((d) => d.id), duration: Math.round(design.duration * 10) / 10, design: true, characterAssetId: sourceAssetId, voAssetId, plateAssetId: plate, layerId: layer.id }
    })
    return 1
  }

  /** H3's green-screen take → keyed VP9-alpha WebM on the motion master's character layer (one change set). */
  private async applyDesignPerformance(projectId: string, jobId: string, target: z.infer<typeof runTargetSchema>, resultAssetId: string): Promise<void> {
    const { store, campaign, assets, projectPath } = this.deps.context(projectId)
    if (store.getChangeSet(`regen-${jobId}`)) return
    let keyedRev = [...assets.list(campaign.id)].reverse().find((a) => a.meta['purpose'] === 'performance-keyed' && a.meta['sourceJobId'] === jobId)?.assetId ?? null
    if (!keyedRev) {
      const raw = this.mediaRef(projectId, resultAssetId)
      const name = (target.characterAssetId ? assets.get(target.characterAssetId)?.name : null) ?? 'Character'
      await mkdir(join(projectPath, 'temp'), { recursive: true })
      const dir = await mkdtemp(join(projectPath, 'temp', 'performance-'))
      try {
        const file = this.deps.media.getRevisionFile(projectId, raw.revisionId)
        const keyed = await this.performanceMedia.keyClip(file.absolutePath, dir, { extendToSec: target.duration })
        // Seen live 2026-10-01: H3 sometimes pushes in to a close-up (the keyed union touches 3–4 frame
        // edges, so the character is tiny at the start and cropped later). The first such take gets the retry.
        const takes = store.listJobLinks(campaign.id).filter((l) => l.purpose === 'regen:performance' && runTargetSchema.safeParse(l.target).data?.run === target.run).length
        if (keyed.touchesEdges.length >= 3 && takes < 2) throw new Error('H3 pushed in to a close-up (the character fills the frame edges), so the take cannot be keyed cleanly')
        const { asset } = await this.deps.media.ingestGenerated(projectId, keyed.videoPath, `Talking ${name} (keyed)`, {
          kind: 'campaign-performance-keyed', sourceJobId: jobId, sourceAssetId: resultAssetId, sourceRevisionId: raw.revisionId, characterAssetId: target.characterAssetId,
          models: [{ endpointId: ENDPOINTS.performance, role: 'talking performance (H3 Max speaks the lines)', jobId }],
          voiceReferenceAssetId: target.voAssetId,
          keying: { tool: 'ffmpeg chromakey + edge-band despill → VP9 alpha WebM', keyColor: keyed.keyColor, crop: keyed.crop, transparentShare: keyed.transparentShare, touchesEdges: keyed.touchesEdges },
          idleExtension: target.duration > (raw.durationSec ?? 0) + 0.1 ? { fromSec: raw.durationSec, toSec: target.duration, method: 'ping-pong of the last ~1.2 s (silent idle tail)' } : null,
          audio: 'muted — the motion master keeps its voiceover'
        })
        assets.upsert({ assetId: asset.id, campaignId: campaign.id, role: 'character', slot: 'performance', name: `Talking ${name} (keyed)`, source: 'generated', libraryAssetId: null, libraryRevisionId: null, jobId: null, meta: { run: target.run, purpose: 'performance-keyed', sourceJobId: jobId, derivedFrom: target.characterAssetId, keyColor: keyed.keyColor } })
        keyedRev = asset.id
        if (keyed.touchesEdges.length) this.deps.notify(projectId, `Heads-up: in part of the talking take the character reaches the ${keyed.touchesEdges.join('/')} edge of the green screen (H3 moved the camera), so it may look cut off there. Ask for a new take if it bothers you.`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const attempts = store.listJobLinks(campaign.id).filter((l) => l.purpose === 'regen:performance' && runTargetSchema.safeParse(l.target).data?.run === target.run).length
        if (/green screen|transparency|keyed out|close-up/i.test(message) && attempts < 2) {
          // One bounded retry of the SAME model and inputs (new seed); the request's single note waits for it.
          const deliverables = store.listDeliverables(campaign.id).filter((d) => (target.targets ?? []).includes(d.id))
          const again = await this.regenerateDesignCharacter(projectId, target.prompt, deliverables, { ...target }, target).catch(() => 0)
          if (again) {
            this.deps.notify(projectId, `The talking take could not be keyed (${message}). Trying H3 Max once more with the same inputs — nothing else is substituted.`)
            return
          }
        }
        this.reportOnce(projectId, `performance-key:${jobId}`, `The talking character could not be keyed: ${message}. The current character is unchanged — nothing else was substituted.`)
        return
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
    const ref = this.mediaRef(projectId, keyedRev)
    // The keyed WebM is silent (-an); H3's own take carries the spoken lines.
    const rawRevision = (() => {
      try {
        return this.mediaRef(projectId, resultAssetId).revisionId
      } catch {
        return null
      }
    })()
    const characterName = (target.characterAssetId ? assets.get(target.characterAssetId)?.name : null) ?? undefined
    if (this.deps.context(projectId).store.getChangeSet(`regen-${jobId}`)) return
    const pre = this.deps.context(projectId).store
    const targets = pre.listDeliverables(campaign.id).filter((d) => (target.targets ?? []).includes(d.id) && d.kind === 'video')
    const ops: Array<{ op: 'design'; ops: DesignOpInput[]; lenient: true; documentIds: string[] }> = []
    let voiceNote = ''
    for (const d of targets) {
      const design = pre.getDocument(d.documentId).doc.design
      const layer = design?.layers.find((l) => l.id === target.layerId) ?? design?.layers.find((l) => l.role === 'character' && (l.kind === 'image' || l.kind === 'video'))
      if (!design || !layer) continue
      const docOps: DesignOpInput[] = [{ op: 'setLayerMedia', layerId: layer.id, kind: 'video', revisionId: ref.revisionId, fit: 'contain' }]
      if (rawRevision) {
        try {
          const voice = await this.characterVoiceOps(projectId, design, rawRevision, { id: layer.id, start: layer.motion?.start ?? 0 }, characterName)
          if (voice) {
            docOps.push(...voice.ops)
            voiceNote = voice.note
          }
        } catch (error) {
          voiceNote = ` H3's own voice could not be used (${error instanceof Error ? error.message : String(error)}); the voiceover is unchanged.`
        }
      }
      ops.push({ op: 'design', ops: docOps, lenient: true, documentIds: [d.documentId] })
    }
    const fresh = this.deps.context(projectId).store
    if (fresh.getChangeSet(`regen-${jobId}`)) return
    if (!ops.length) return
    if (voiceNote) this.regenNotes.set(target.run, voiceNote)
    fresh.applyChangeSet(
      { id: `regen-${jobId}`, campaignId: campaign.id, request: `Talking character${target.prompt ? `: ${target.prompt.slice(0, 80)}` : ''}`, scope: { kind: 'selection', deliverableIds: targets.map((d) => d.id) }, targetIds: targets.map((d) => d.id), ops: ops.map((o) => compositionOpSchema.parse(o)), origin: 'agent' },
      { respectPins: false }
    )
  }

  /**
   * One chat completion note per regeneration REQUEST (all its family jobs and
   * chained H3 re-animations share `target.run`), posted once the last of them
   * is terminal. Idempotent: in-memory key + a persisted message carrying the
   * group's job ids, so duplicate completions / restarts never repost it.
   */
  private reportRegenGroup(projectId: string, run: string, currentJobId: string, currentState: string): void {
    const { store, campaign } = this.deps.context(projectId)
    const links = store.listJobLinks(campaign.id).filter((l) => l.purpose.startsWith('regen:') && runTargetSchema.safeParse(l.target).data?.run === run)
    if (!links.length) return
    const terminal = ['succeeded', 'failed', 'cancelled']
    const states = links.map((l) => (l.jobId === currentJobId ? currentState : this.jobState(projectId, l.jobId)?.state ?? 'failed'))
    if (states.some((st) => !terminal.includes(st))) return
    const key = `regen-done:${run}`
    if (this.reportedFailures.has(key)) return
    const jobIds = links.map((l) => l.jobId)
    if (store.listMessages(campaign.id).some((m) => m.meta.jobIds?.some((id) => jobIds.includes(id)))) return
    this.reportedFailures.add(key)
    const sets = jobIds.flatMap((id) => {
      const cs = store.getChangeSet(`regen-${id}`)
      return cs && cs.status === 'applied' ? [cs] : []
    })
    if (!sets.length) return
    const deliverables = store.listDeliverables(campaign.id)
    const changedDocs = new Set(sets.flatMap((cs) => Object.keys(cs.after)))
    const touched = deliverables.filter((d) => changedDocs.has(d.documentId))
    // Legacy (template) documents post their own per-job notes in applyRegeneration.
    if (!touched.some((d) => store.getDocument(d.documentId).doc.design)) return
    const roles = new Set(links.map((l) => runTargetSchema.safeParse(l.target).data?.role))
    const failed = states.filter((st) => st !== 'succeeded').length
    const lead = roles.has('performance')
      ? `The talking character is in on ${touched.map((d) => d.label).join(' and ') || 'nothing (already current)'} — H3 Max performed the lines on a green screen, keyed out to a transparent clip (muted; the voiceover is unchanged).`
      : roles.has('clip')
      ? `The H3 Max clips are in on ${touched.map((d) => d.label).join(' and ') || 'nothing (already current)'} — your stills now play as video.`
      : roles.has('background')
      ? `The new background is in on ${touched.map((d) => d.label).join(' and ') || 'nothing (already current)'}${roles.has('footage') ? ' — the motion is re-animated from it with H3 Max' : ''}.`
      : `The new ${roles.has('vo') ? 'voiceover' : roles.has('footage') ? 'footage' : [...roles][0] ?? 'media'} is in on ${touched.map((d) => d.label).join(' and ') || 'nothing (already current)'}.`
    const last = sets.at(-1)!
    store.appendMessage(campaign.id, {
      role: 'assistant',
      text: `${lead} Undo restores the previous version.${this.regenNotes.get(run) ?? (roles.has('vo') ? ' Captions keep the previous timing.' : '')}${failed > 0 ? ` (${failed} of ${links.length} jobs did not land; those sizes keep the previous version.)` : ''}`,
      meta: { kind: 'edit', changeSetId: last.id, scopeLabel: last.scopeLabel, targetIds: touched.map((d) => d.id), jobIds }
    })
    this.regenNotes.delete(run)
  }

  private async applyRegeneration(projectId: string, jobId: string, target: RunTarget, assetId: string): Promise<void> {
    const { store, campaign } = this.deps.context(projectId)
    if (store.getChangeSet(`regen-${jobId}`)) return
    const ids = target.targets ?? []
    if (!ids.length || target.role === 'montage') return
    const designTargets = store.listDeliverables(campaign.id).filter((d) => ids.includes(d.id) && store.getDocument(d.documentId).doc.design)
    if (designTargets.length) return await this.applyDesignRegeneration(projectId, jobId, target, assetId, designTargets)
    const ref = this.mediaRef(projectId, assetId)
    const media = { assetId: ref.assetId, revisionId: ref.revisionId, width: ref.width, height: ref.height }
    let captionOp: { op: 'setCaptionSegments'; segments: CaptionSegment[]; sourceAudioRevisionId: string } | null = null
    if (target.role === 'vo') {
      // Never truncate speech (spec §8): a take longer than the spot allows is not applied.
      const tooLong = ids.filter((id) => {
        const d = store.listDeliverables(campaign.id).find((x) => x.id === id)
        if (!d) return false
        const doc = store.getDocument(d.documentId).doc
        const item = doc.audio.find((a) => a.role === 'vo')
        return item !== undefined && (ref.durationSec ?? 0) > doc.output.duration - item.start + 0.05
      })
      if (tooLong.length) {
        store.appendMessage(campaign.id, { role: 'assistant', text: `The new voiceover (${ref.durationSec?.toFixed(1)} s) is longer than ${tooLong.length} spot(s) allow, so it was not applied — shorten the script or lengthen the video. The take is kept in the asset library.`, meta: { kind: 'error' } })
        return
      }
      const words = await this.transcribe(projectId, assetId)
      const start = 0.4
      captionOp = { op: 'setCaptionSegments', segments: captionCues(words, start), sourceAudioRevisionId: ref.revisionId }
    }
    let applyIds = ids
    if (target.role === 'background') {
      // Stills take the new image directly; videos are re-animated from it
      // with H3 Max (same motion prompt) and updated when that job lands.
      const all = store.listDeliverables(campaign.id)
      const videos = all.filter((d) => ids.includes(d.id) && d.kind === 'video')
      applyIds = ids.filter((id) => !videos.some((v) => v.id === id))
      const chained = store.listJobLinks(campaign.id).some((l) => runTargetSchema.safeParse(l.target).data?.chainOf === jobId)
      if (videos.length && target.family && !chained) {
        const family = target.family
        this.submit(projectId, {
          endpointId: ENDPOINTS.footage,
          providerInput: { prompt: this.footagePromptFor(projectId, family), duration: Math.max(5, Math.min(15, Math.round(videos[0]!.duration))), resolution: '1080P', prompt_expansion_mode: 'balanced' },
          uploads: [{ payloadPath: 'image_url', revisionId: ref.revisionId }],
          displayName: `Re-animate new background ${FAMILY_ASPECT[family]} (H3 Max)`,
          purpose: `regen:footage:${family}`,
          target: { ...target, role: 'footage', prompt: this.footagePromptFor(projectId, family), targets: videos.map((v) => v.id), chainOf: jobId }
        })
        store.appendMessage(campaign.id, { role: 'assistant', text: `New ${FAMILY_ASPECT[family]} background is in${applyIds.length ? ` on ${applyIds.length} still(s)` : ''}; H3 Max is re-animating it for ${videos.length} video(s).`, meta: { kind: 'status' } })
      }
      if (!applyIds.length) return
    }
    const ops =
      target.role === 'background'
        ? [{ op: 'replaceMedia' as const, match: { roles: ['background' as const] }, media }]
        : target.role === 'footage'
          ? [{ op: 'replaceMedia' as const, match: { roles: ['footage' as const] }, media }]
          : [
              { op: 'replaceAudio' as const, role: target.role as 'vo' | 'music' | 'sfx', media: { assetId: ref.assetId, revisionId: ref.revisionId, durationSec: ref.durationSec ?? 1 } },
              ...(captionOp ? [captionOp] : [])
            ]
    const cs = store.applyChangeSet({
      id: `regen-${jobId}`,
      campaignId: campaign.id,
      request: `New ${target.role}: ${target.prompt.slice(0, 80)}`,
      scope: { kind: 'selection', deliverableIds: applyIds },
      targetIds: applyIds,
      ops,
      origin: 'agent'
    })
    store.appendMessage(campaign.id, {
      role: 'assistant',
      text: `The new ${target.role} is in on ${Object.keys(cs.after).length} deliverable(s). Undo restores the previous version.`,
      meta: { kind: 'edit', changeSetId: cs.id, scopeLabel: cs.scopeLabel, targetIds: applyIds }
    })
  }
}

/** A plate/footage layer's slot (`plate-<family>`); legacy layers without one belong to the document's own family. */
function designPlateSlot(l: { src?: { slot?: string } }, own: DesignFamily): string {
  return l.src?.slot ?? `plate-${own}`
}

function stripExtra(ref: MediaRef & { durationSec?: number | null; meta?: unknown }): MediaRef {
  return { assetId: ref.assetId, revisionId: ref.revisionId, width: ref.width, height: ref.height, ...(ref.libraryRevisionId ? { libraryRevisionId: ref.libraryRevisionId } : {}) }
}

export { findPreset }
