/**
 * Campaign Maker orchestration (spec §3, §6, §8).
 *
 * One campaign = one project workspace (its own SQLite + media store), so the
 * inherited media ingest, protocol authorization, generation queue and
 * restart recovery all apply unchanged. The brand library lives in the
 * global database and is ADOPTED into each campaign as pinned copies (A10).
 *
 * The LLM never touches persistence directly: it proposes validated JSON
 * (brief, concepts, `{scope, ops}` edit intents) and this service applies it
 * through CampaignStore's transactional, revision-guarded API.
 */
import { END_CARD_TEXT_ONLY_DIRECTION, stripPreEndCardText, wantsEndCardTextOnly } from '@shared/campaign/design-guards'
import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { AppError } from '@shared/ipc/envelope'
import {
  campaignBriefSchema,
  conceptEditPatchSchema,
  conceptSchema,
  type CampaignBrief,
  type Concept,
  type ConceptEditPatch,
  type DeliverableView
} from '@shared/campaign/domain'
import { applyOps, compositionOpSchema, type CompositionOpInput } from '@shared/campaign/ops'
import { DesignOpError, type DesignOpInput } from '@shared/campaign/design-ops'
import { conceptContentFields, diffConceptFields, headsOf, historyOf, isSuperseded } from '@shared/campaign/concept-versions'
import { filterDeliverables, resolveScope, targetScopeSchema, type TargetScope } from '@shared/campaign/scope'
import { ratioClassOf, type Deliverable, type RatioClass } from '@shared/campaign/deliverables'
import { customPreset, fillPlacementPresetIds, findPreset, PLACEMENT_CATALOG_VERSION } from '@shared/campaign/placements'
import type { CampaignState } from '@shared/ipc/schema/campaign'
import { classifyImport } from '@shared/campaign/import-classify'
import { describeAssetMedia, findMentioned, mentionPromptLines, mentionTokens, resolveMentions, unknownMentionNote } from '@shared/campaign/asset-mentions'
import { conceptOverlaySchema, mediaPlanItemSchema } from '@shared/campaign/domain'
import type { AssignableAssetRole } from '@shared/ipc/schema/campaign'
import { extractLocalPathCandidates, extractWebLinks } from '@shared/campaign/chat-paths'
import type { PathAuthorizer } from '../../ipc/path-authorization'
import type { GenerationQueue, CompletionEvent } from '../../generation/queue'
import type { FalQueueAdapter } from '../../generation/adapter'
import type { CatalogService } from '../catalog'
import type { Logger } from '../logger'
import type { MediaService } from '../media'
import type { ProjectSessionService } from '../project-session'
import type { ProjectService } from '../projects'
import type { SettingsRepository } from '../../repositories/settings'
import type { StoryboardLlm } from '../storyboard/llm'
import { parseJson } from '../storyboard/llm'
import { CampaignStore } from './store'
import { CampaignAssetsRepository, type CampaignAssetRow } from './assets-repo'
import type { LibraryService } from './library'
import { readFontMeta, postscriptFor } from './font-meta'
import {
  CAMPAIGN_PROMPT_VERSION,
  brandNotesFor,
  conceptSystemPrompt,
  conceptUserPrompt,
  conceptRevisionSystemPrompt,
  conceptRevisionUserPrompt,
  editSystemPrompt,
  editUserPrompt,
  extractionSystemPrompt,
  extractionUserPrompt,
  interviewSystemPrompt,
  interviewUserPrompt,
  transcriptText
} from './prompts'
import { QC_PROMPT_VERSION, qcSystemPrompt, qcUserPrompt } from './prompts'
import { decideQc, firstIssueText, qcLayerSummary, qcResultSchema } from '@shared/campaign/qc'
import type { ChangeSet, QcCheck } from '@shared/campaign/domain'
import { claimRule, unsupportedClaims } from '@shared/campaign/claims'
import { qcRoundFor } from './qc-repo'
import { MediaPipeline, type PipelineDeps } from './pipeline'
import { walkImportPaths } from './import-walk'
import { designChatIntentSchema, designEditSystemPrompt, designEditUserPrompt, docsForApply, protectApproved, summarizeDesignDoc, type DesignChatDoc, type DesignChatIntent } from './design-chat'

export const CAMPAIGN_LLM_MODEL = 'anthropic/claude-opus-5'
/**
 * Fast model for the brief interview reply and the structured brief extraction
 * ONLY (concepts, revisions, edits, QC and design stay on CAMPAIGN_LLM_MODEL).
 * Pinned id, not `~openai/gpt-terra-latest`, so a silent family upgrade can't
 * change behaviour mid-demo. Verified live through fal openrouter/router and
 * router/vision 2026-10-01 (~1.2–1.8 s vs ~3.4 s for Opus on a short JSON
 * prompt); it accepts `temperature`. There is no GPT-6.x Terra on OpenRouter.
 */
export const CAMPAIGN_FAST_MODEL = 'openai/gpt-5.6-terra'
const REGISTRY_KEY = 'campaign_registry_v1'

interface RegistryEntry {
  name: string
  brand: string | null
  stage: string
  updatedAt: string
  deliverableCount: number
}

export interface CampaignServiceDeps {
  session: ProjectSessionService
  projects: ProjectService
  media: MediaService
  generation: GenerationQueue
  catalog: CatalogService
  adapter: FalQueueAdapter
  llm: StoryboardLlm
  library: LibraryService
  pathAuthorizer: PathAuthorizer
  confirmImport: (paths: string[]) => Promise<boolean>
  settings: SettingsRepository
  logger: Logger
  emit: (projectId: string, reason: string) => void
  model?: string
  /** Interview + brief extraction model (defaults to CAMPAIGN_FAST_MODEL). */
  fastModel?: string
}

const conceptListSchema = z.object({
  concepts: z.array(
    conceptSchema.omit({ id: true, status: true, createdAt: true }).extend({
      mediaPlan: z
        .array(mediaPlanItemSchema.omit({ endpoint: true }).extend({ role: mediaPlanItemSchema.shape.role.catch('other') }))
        .default([]),
      overlays: z.array(conceptOverlaySchema).catch([]).default([])
    })
  ).min(1)
})

const conceptChangeShape = conceptSchema.pick({
  headline: true, subhead: true, cta: true, hook: true, message: true, title: true,
  compositionIdea: true, voScript: true, voDirection: true, musicDirection: true,
  sfxDirection: true, beats: true, montage: true, palette: true, mediaPlan: true,
  overlays: true, whyItFits: true
}).shape
type ConceptChanges = Partial<Pick<Concept, keyof typeof conceptChangeShape>>
// Only fields the model actually sent: Zod 4 fills `.default()` values even
// inside `.partial()`, which silently blanked every unmentioned field (seen live:
// a headline-only revision wiped subhead, CTA, music, beats, montage and media plan).
const conceptChangesSchema = z.object(
  Object.fromEntries(
    Object.entries(conceptChangeShape).map(([key, field]) => [key, (field instanceof z.ZodDefault ? field.unwrap() : field).optional()])
  )
) as unknown as z.ZodType<ConceptChanges>
const conceptRevisionIntentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('revise'), conceptId: z.string(), changes: conceptChangesSchema,
    note: z.string().max(200), reply: z.string() }),
  z.object({ kind: z.literal('propose'), count: z.number().int().min(1).max(3), direction: z.string(), reply: z.string() }),
  z.object({ kind: z.literal('question'), reply: z.string() }),
  z.object({ kind: z.literal('chat'), reply: z.string() })
])

/**
 * LLM-facing only: "use <imported file> as the logo". Resolved in main to a
 * typed replaceMedia op (the shared op vocabulary stays media-ref based).
 */
const useAssetOpSchema = z.object({
  op: z.literal('useAsset'),
  match: z.object({ roles: z.array(z.string()).optional(), layerIds: z.array(z.string()).optional() }),
  asset: z.string().min(1)
})

/** LLM-facing: "put #PopperLeft bottom left" — resolved in main to a typed addOverlay op. */
const placeCharacterOpSchema = z.object({
  op: z.literal('placeCharacter'),
  asset: z.string().min(1),
  position: z.enum(['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center']).catch('bottom-left').default('bottom-left'),
  motion: z.enum(['pop', 'idle', 'none']).catch('pop').default('pop')
})

const editIntentSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('edit'),
    scope: targetScopeSchema,
    ops: z.array(z.union([compositionOpSchema, useAssetOpSchema, placeCharacterOpSchema])).min(1),
    reply: z.string(),
    /** A text/style edit plus new media in one request ("stroke + new backgrounds"). */
    alsoRegenerate: z.object({ role: z.enum(['background', 'footage', 'vo', 'music', 'sfx']), prompt: z.string().min(1) }).optional()
  }),
  z.object({ kind: z.literal('question'), reply: z.string() }),
  z.object({ kind: z.literal('chat'), reply: z.string() }),
  z.object({
    kind: z.literal('regenerate'),
    scope: targetScopeSchema,
    role: z.enum(['background', 'footage', 'vo', 'music', 'sfx']),
    prompt: z.string(),
    reply: z.string(),
    /** VO: delivery direction, prebuilt voice name, and new words only if the user changed them. */
    style: z.string().optional(),
    voice: z.string().optional(),
    script: z.string().optional()
  })
])

function zodParser<T>(schema: z.ZodType<T>) {
  return (raw: string) => {
    const result = parseJson(raw, schema)
    return result.success ? { success: true as const, data: result.data } : { success: false as const, error: result.error }
  }
}

const APP_NOTE_MARK = '\n\n[App note — facts, not from the user]\n'

/** The user's own words of a chat request (app-added notes stripped). */
export function verbatimUserText(request: string): string {
  const i = request.indexOf(APP_NOTE_MARK)
  return (i >= 0 ? request.slice(0, i) : request).slice(0, 20000)
}

export class CampaignService {
  private readonly busy = new Map<string, string>()
  private readonly pipeline: MediaPipeline
  private readonly model: string
  private readonly fastModel: string
  /** The app's full project-open transition (drain previous, recover queue); set by the IPC layer. */
  private opener: ((projectId: string) => Promise<void>) | null = null

  setProjectOpener(opener: (projectId: string) => Promise<void>): void {
    this.opener = opener
  }

  private async openProject(projectId: string): Promise<void> {
    if (!this.opener) throw new AppError('CONFLICT', 'Project opener not configured')
    await this.opener(projectId)
  }

  constructor(private readonly deps: CampaignServiceDeps) {
    this.model = deps.model ?? CAMPAIGN_LLM_MODEL
    this.fastModel = deps.fastModel ?? CAMPAIGN_FAST_MODEL
    const pipelineDeps: PipelineDeps = {
      session: deps.session,
      media: deps.media,
      generation: deps.generation,
      catalog: deps.catalog,
      adapter: deps.adapter,
      logger: deps.logger,
      context: (projectId) => this.context(projectId),
      notify: (projectId, text, kind = 'status') => this.notify(projectId, text, kind),
      emit: (projectId, reason) => this.changed(projectId, reason),
      brandFonts: (projectId) => this.brandFonts(projectId),
      shortenScript: async (script, maxWords, direction) => {
        const out = await this.deps.llm.submitAndWait(
          this.model,
          'You tighten advertising voiceover scripts. Keep the idea, the brand name, the CTA and the rhythm the delivery direction implies. Output ONLY the new script text, nothing else.',
          `Delivery: ${direction}\nMaximum ${maxWords} words (hard limit — count them).\nScript:\n${script}`,
          { temperature: 0.4, maxTokens: 400, timeoutMs: 2 * 60_000 }
        )
        const text = out.output.trim().replace(/^["“]|["”]$/g, '')
        const words = text.split(/\s+/).filter(Boolean)
        // Never cut copy mid-phrase: the word budget is guidance for the model, not a knife.
        return words.length ? text : script
      },
      claimSafe: (projectId, text, what) => this.claimSafe(projectId, text, what),
      // HyperFrames master design (Opus; ~1–2 min, ~10k output tokens).
      designCall: async (system, user) => {
        const out = await this.deps.llm.submitAndWait(this.model, system, user, { temperature: 0.9, maxTokens: 20000, timeoutMs: 10 * 60_000 })
        if (out.truncated) throw new AppError('INVALID_OUTPUT', 'The design model ran out of room before finishing the design. Press “Make the master” again.')
        return { output: out.output, model: this.model }
      }
    }
    this.pipeline = new MediaPipeline(pipelineDeps)
    deps.generation.registerCompletionHandler('campaign', (event) => this.onJobComplete(event))
  }

  // -------------------------------------------------------------------------
  // Context helpers

  context(projectId: string) {
    const { db, projectPath } = this.deps.session.getOpenProjectContext(projectId)
    const store = new CampaignStore(db)
    const campaign = store.getCampaign(projectId)
    if (!campaign) throw new AppError('NOT_FOUND', 'This workspace has no campaign')
    return { db, projectPath, store, campaign, assets: new CampaignAssetsRepository(db) }
  }

  private changed(projectId: string, reason: string): void {
    try {
      const { store, campaign } = this.context(projectId)
      this.updateRegistry(projectId, {
        name: campaign.name,
        stage: campaign.stage,
        deliverableCount: store.listDeliverables(campaign.id).length
      })
    } catch {
      // registry is a convenience index; never block the event
    }
    this.deps.emit(projectId, reason)
  }

  /** A status line in the campaign chat (IPC handlers). */
  notifyUser(projectId: string, text: string): void {
    this.notify(projectId, text)
    this.changed(projectId, 'message')
  }

  private notify(projectId: string, text: string, kind: 'status' | 'error' | 'interview' | 'edit' | 'question' = 'status'): void {
    const { store, campaign } = this.context(projectId)
    store.appendMessage(campaign.id, { role: 'assistant', text, meta: { kind } })
    this.changed(projectId, 'message')
  }

  private async withBusy<T>(projectId: string, label: string, task: () => Promise<T>): Promise<T> {
    if (this.busy.has(projectId)) {
      throw new AppError('CONFLICT', `Still working on: ${this.busy.get(projectId)}`)
    }
    this.busy.set(projectId, label)
    this.deps.emit(projectId, 'busy')
    try {
      return await task()
    } finally {
      this.busy.delete(projectId)
      this.deps.emit(projectId, 'busy')
    }
  }

  private registry(): Record<string, RegistryEntry> {
    return this.deps.settings.get<Record<string, RegistryEntry>>(REGISTRY_KEY) ?? {}
  }

  private updateRegistry(projectId: string, patch: Partial<RegistryEntry>): void {
    const all = this.registry()
    const prev = all[projectId] ?? { name: 'Campaign', brand: null, stage: 'brief', updatedAt: '', deliverableCount: 0 }
    all[projectId] = { ...prev, ...patch, updatedAt: new Date().toISOString() }
    this.deps.settings.set(REGISTRY_KEY, all)
  }

  // -------------------------------------------------------------------------
  // Campaign lifecycle

  list(): Array<{ projectId: string; name: string; brand: string | null; stage: CampaignState['campaign']['stage']; updatedAt: string; deliverableCount: number }> {
    const known = new Set(this.deps.projects.list().map((p) => p.id))
    return Object.entries(this.registry())
      .filter(([projectId]) => known.has(projectId))
      .map(([projectId, e]) => ({
        projectId,
        name: e.name,
        brand: e.brand,
        stage: (['brief', 'concepts', 'masters', 'deliverables', 'export'] as const).find((s) => s === e.stage) ?? 'brief',
        updatedAt: e.updatedAt,
        deliverableCount: e.deliverableCount
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  async create(input: { name: string; brand: string; product?: string; briefText?: string }): Promise<{ projectId: string }> {
    const project = this.deps.projects.create(input.name)
    await this.openProject(project.id)
    const brand = this.deps.library.ensureBrand(input.brand.trim())
    const product = input.product?.trim() ? this.deps.library.ensureProduct(brand.id, input.product.trim()) : null
    const { db } = this.deps.session.getOpenProjectContext(project.id)
    const store = new CampaignStore(db)
    const campaign = store.createCampaign({
      projectId: project.id,
      name: input.name,
      brandId: brand.id,
      ...(product ? { productId: product.id } : {})
    })
    store.setPlacementCatalogVersion(campaign.id, PLACEMENT_CATALOG_VERSION)
    const brief = { ...campaign.brief, brand: brand.name, product: product?.name ?? '' }
    store.updateBrief(campaign.id, campaignBriefSchema.parse(brief), campaign.revision)
    this.updateRegistry(project.id, { name: input.name, brand: brand.name, stage: 'brief', deliverableCount: 0 })

    // Brand/product library carries into the new campaign as pinned copies.
    const adopted = await this.adoptLibrary(project.id)
    store.appendMessage(campaign.id, {
      role: 'assistant',
      text: adopted.length
        ? `New campaign for ${brand.name}. I brought in your saved brand assets: ${adopted.join(', ')}. Tell me about the campaign — or paste a brief — and I'll ask only what's missing.`
        : `New campaign for ${brand.name}. Paste a brief or tell me what we're making; add your logo and brand files with the Import buttons. I'll ask only what's missing.`,
      meta: { kind: 'interview' }
    })
    if (input.briefText?.trim()) {
      // Run the first interview turn on the pasted brief, but don't hold the
      // create call hostage to the LLM.
      void this.sendMessage(project.id, input.briefText.trim(), []).catch((error) =>
        this.deps.logger.warn('Initial brief turn failed', { error: String(error) })
      )
    }
    return { projectId: project.id }
  }

  async open(projectId: string): Promise<CampaignState> {
    await this.openProject(projectId)
    const { store, campaign } = this.context(projectId)
    // Queue recovery already re-notified completed jobs; re-check the master
    // pipeline so a restart mid-production resumes deterministically.
    await this.pipeline.advance(projectId).catch((error) =>
      this.deps.logger.warn('Campaign pipeline resume failed', { error: String(error) })
    )
    this.updateRegistry(projectId, { name: campaign.name, stage: campaign.stage, deliverableCount: store.listDeliverables(campaign.id).length })
    return this.state(projectId)
  }

  state(projectId: string): CampaignState {
    const { store, campaign, assets } = this.context(projectId)
    const deliverables = store.listDeliverableViews(campaign.id)
    const mediaById = new Map(this.deps.media.listAssets(projectId).map((a) => [a.asset.id, a]))
    const assetRows = assets.list(campaign.id)
    const issues: string[] = []
    const fonts = this.brandFonts(projectId)
    if (!fonts.some((f) => f.family === 'Focal') && campaign.brief.brand.toLowerCase() === 'fal') {
      issues.push('fal headline font (Focal) is not in the brand library yet — import it with "Font", otherwise text uses the Inter substitute.')
    }
    const unknownArt = unknownMentionNote(resolveMentions(campaign.brief.artDirection, this.mentionables(projectId)).unknown)
    if (unknownArt) issues.push(`Art direction: ${unknownArt}`)
    const jobs = store.listJobLinks(campaign.id).flatMap((link) => {
      try {
        const job = this.deps.generation.get(projectId, link.jobId)
        return [{
          id: job.id,
          purpose: link.purpose,
          displayName: job.displayName,
          state: job.state,
          endpointId: job.endpointId,
          error: job.errorMessage,
          falRequestId: job.falRequestId,
          createdAt: job.createdAt,
          completedAt: job.completedAt
        }]
      } catch {
        return []
      }
    })
    return {
      projectId,
      campaign: {
        id: campaign.id,
        name: campaign.name,
        stage: campaign.stage,
        brand: campaign.brief.brand || null,
        product: campaign.brief.product || null,
        brief: campaign.brief,
        briefRevision: campaign.revision,
        placementCatalogVersion: campaign.placementCatalogVersion
      },
      messages: store.listMessages(campaign.id),
      concepts: store.listConcepts(campaign.id),
      deliverables,
      approvals: store.listApprovals(campaign.id),
      changeSets: store.listChangeSets(campaign.id).slice(-30),
      jobs,
      assets: assetRows.flatMap((row) => {
        const media = mediaById.get(row.assetId)
        if (!media) return []
        const rev = media.activeRevision
        return [{
          assetId: row.assetId,
          source: row.source,
          revisionId: rev.id,
          name: row.name,
          role: row.role,
          mediaKind: media.asset.kind,
          width: rev.width ?? null,
          height: rev.height ?? null,
          durationSec: rev.durationSeconds ?? null,
          url: `falmm-media://media/${projectId}/${rev.id}`,
          libraryRevisionId: row.libraryRevisionId,
          provenance: describeProvenance(row, rev.provenance)
        }]
      }),
      sources: store.listSourceAttachments(campaign.id)
        .filter((source) => !assets.removalState(campaign.id, 'source').has(source.id))
        .map((source) => ({ id: source.id, originalName: source.originalName, mime: source.mime })),
      fonts: fonts.map((f) => ({ family: f.family, url: f.url, weight: f.weight, style: f.style, postscriptName: f.postscriptName, libraryRevisionId: f.libraryRevisionId })),
      busy: this.busy.get(projectId) ?? null,
      issues
    }
  }

  // -------------------------------------------------------------------------
  // Brand library

  /** Fonts registered in the campaign brand's library (served over fcm route). */
  brandFonts(projectId: string): Array<{ family: string; url: string; weight: string; style: 'normal' | 'italic'; postscriptName: string; weightPs: (w: number) => string; libraryRevisionId: string; path: string }> {
    const { campaign } = this.context(projectId)
    if (!campaign.brandId) return []
    return this.deps.library
      .listAssets({ brandId: campaign.brandId })
      .filter((a) => a.role === 'font')
      .flatMap((asset) => {
        // A campaign renders with the font revision it pinned; a newer
        // library upload never silently changes an existing campaign.
        const pinned = campaign.libraryPins[asset.id]
        const rev = asset.revisions.find((r) => r.id === pinned) ?? (pinned ? undefined : asset.revisions.at(-1))
        if (!rev) return []
        const path = this.deps.library.revisionPath(rev.id)
        try {
          const meta = readFontMeta(path)
          return [{
            family: meta.family,
            url: `falmm-media://brandfont/${rev.id}`,
            weight: meta.cssWeight,
            style: meta.italic ? ('italic' as const) : ('normal' as const),
            postscriptName: meta.postscriptName,
            weightPs: (w: number) => postscriptFor(meta, w).name,
            libraryRevisionId: rev.id,
            path
          }]
        } catch {
          return []
        }
      })
  }

  /** Protocol route: only library revisions of role 'font' are servable. */
  brandFontFile(revisionId: string): string {
    const rev = this.deps.library.getRevision(revisionId)
    const asset = this.deps.library.listAssets({}).find((a) => a.id === rev.assetId)
    if (!asset || asset.role !== 'font') throw new AppError('NOT_FOUND', 'Not a brand font')
    return this.deps.library.revisionPath(revisionId)
  }

  private async adoptLibrary(projectId: string): Promise<string[]> {
    const { store, campaign, assets } = this.context(projectId)
    if (!campaign.brandId) return []
    const pins: Record<string, string> = { ...campaign.libraryPins }
    const adopted: string[] = []
    for (const asset of this.deps.library.listAssets({ brandId: campaign.brandId })) {
      if (!['logo', 'product', 'ornament', 'background'].includes(asset.role)) continue
      if (asset.productId && asset.productId !== campaign.productId) continue
      const approved = [...asset.revisions].reverse().find((r) => r.approved) ?? asset.revisions.at(-1)
      if (!approved) continue
      const path = this.deps.library.revisionPath(approved.id)
      if (!/\.(png|jpe?g|webp|mp4|mov|wav|mp3)$/i.test(path)) continue
      const [result] = await this.deps.media.importFiles(projectId, [path])
      if (!result?.ok || !result.asset) continue
      assets.upsert({
        assetId: result.asset.id,
        campaignId: campaign.id,
        role: asset.role,
        slot: null,
        name: asset.name,
        source: 'library',
        libraryAssetId: asset.id,
        libraryRevisionId: approved.id,
        jobId: null
      })
      pins[asset.id] = approved.id
      adopted.push(`${asset.name} (v${approved.version})`)
    }
    store.setLibraryPins(campaign.id, pins)
    return adopted
  }

  /**
   * Import files chosen in main's dialog. Brand/product-scoped assets go into
   * the global library as new immutable revisions AND are adopted into this
   * campaign; campaign-scoped assets stay local.
   */
  async importAssets(projectId: string, role: string, scope: 'brand' | 'product' | 'campaign', paths: string[]): Promise<void> {
    const result = await this.importAssetGroup(projectId, role, scope, paths)
    if (result.notes.length || result.duplicates.length) this.notify(projectId, `${result.notes.length ? `Imported: ${result.notes.join('; ')}.` : 'Imported 0 files.'}${result.duplicates.length ? ` Skipped ${result.duplicates.length} (already imported).` : ''}`)
    this.changed(projectId, 'assets')
  }

  removeAssets(projectId: string, items: Array<{ kind: 'asset' | 'source'; id: string }>): CampaignState {
    const { db, store, campaign, assets } = this.context(projectId)
    const allAssets = new Map(assets.listAll(campaign.id).map((row) => [row.assetId, row]))
    const allSources = new Map(store.listSourceAttachments(campaign.id).map((row) => [row.id, row]))
    const removedAssets = assets.removalState(campaign.id, 'asset')
    const removedSources = assets.removalState(campaign.id, 'source')
    const inUse = new Set<string>()
    const heads = db.prepare(`SELECT r.body_json FROM campaign_document_revisions r
      JOIN campaign_documents d ON d.id = r.document_id AND d.head_revision = r.revision
      JOIN campaign_deliverables v ON v.id = d.deliverable_id WHERE v.campaign_id = ?`)
      .all<{ body_json: string }>(campaign.id)
    const visit = (value: unknown): void => {
      if (!value || typeof value !== 'object') return
      if ('assetId' in value && typeof value.assetId === 'string') inUse.add(value.assetId)
      for (const child of Object.values(value)) visit(child)
    }
    for (const head of heads) visit(JSON.parse(head.body_json) as unknown)
    const kept: string[] = []
    const managed: string[] = []
    let count = 0
    db.transaction(() => {
      for (const item of new Map(items.map((entry) => [`${entry.kind}:${entry.id}`, entry])).values()) {
        if (item.kind === 'source') {
          if (!allSources.has(item.id) || removedSources.has(item.id)) continue
          assets.recordAction(campaign.id, 'source', item.id, 'remove')
          count++
          continue
        }
        const asset = allAssets.get(item.id)
        if (!asset || removedAssets.has(item.id)) continue
        if (asset.source === 'generated') {
          managed.push(asset.name)
          continue
        }
        if (inUse.has(item.id)) {
          kept.push(asset.name)
          continue
        }
        assets.recordAction(campaign.id, 'asset', item.id, 'remove')
        count++
      }
    })
    this.notify(projectId, `Removed ${count} ${count === 1 ? 'asset' : 'assets'} from this campaign (files stay in the project folder).${kept.length ? ` Kept ${kept.length} in use: ${kept.join(', ')}.` : ''}${managed.length ? ` Kept ${managed.length} production-managed: ${managed.join(', ')}.` : ''}`)
    this.changed(projectId, 'assets')
    return this.state(projectId)
  }

  /** User correction of an imported asset's role (append-only history in the asset's meta). */
  setAssetRole(projectId: string, assetId: string, role: AssignableAssetRole): CampaignState {
    const { campaign, assets } = this.context(projectId)
    const row = assets.list(campaign.id).find((a) => a.assetId === assetId)
    if (!row) throw new AppError('NOT_FOUND', 'That asset is not in this campaign')
    if (row.source === 'generated') throw new AppError('INVALID_INPUT', 'Production-made media keeps its role')
    if (row.role !== role) {
      assets.setRole(assetId, role)
      this.deps.logger.info('Campaign asset role changed', { assetId, from: row.role, to: role })
    }
    this.changed(projectId, 'assets')
    return this.state(projectId)
  }

  private async importAssetGroup(projectId: string, role: string, scope: 'brand' | 'product' | 'campaign', paths: string[]): Promise<{ notes: string[]; names: string[]; failed: string[]; duplicates: string[] }> {
    const { store, campaign, assets, projectPath } = this.context(projectId)
    const notes: string[] = []
    const names: string[] = []
    const failed: string[] = []
    const duplicates: string[] = []
    const mediaById = new Map(this.deps.media.listAssets(projectId).map(({ asset, activeRevision }) => [asset.id, activeRevision.checksum]))
    const importedHashes = new Set(assets.list(campaign.id)
      .filter((asset) => asset.role === role)
      .map((asset) => mediaById.get(asset.assetId))
      .filter((hash): hash is string => Boolean(hash)))
    const removedAssets = assets.removalState(campaign.id, 'asset')
    const oldAssets = assets.listAll(campaign.id).filter((asset) => removedAssets.has(asset.assetId) && asset.role === role)
    const sourceAttachments = store.listSourceAttachments(campaign.id)
    const removedSources = assets.removalState(campaign.id, 'source')
    const sourceHashes = new Set(sourceAttachments.filter((source) => !removedSources.has(source.id)).map((attachment) => attachment.sha256))
    for (const path of paths) {
      const ext = extname(path).toLowerCase()
      const name = basename(path, ext)
      const renderable = /\.(png|jpe?g|webp|mp4|mov|webm|wav|mp3|m4a)$/.test(ext)
      const hash = await fileSha256(path)
      if ((renderable && role !== 'font' && role !== 'guide' ? importedHashes : sourceHashes).has(hash)) {
        duplicates.push(path)
        continue
      }
      const old = renderable && role !== 'font' && role !== 'guide'
        ? oldAssets.find((asset) => mediaById.get(asset.assetId) === hash)
        : sourceAttachments.find((source) => removedSources.has(source.id) && source.sha256 === hash)
      if (old) {
        if ('assetId' in old) assets.recordAction(campaign.id, 'asset', old.assetId, 'restore')
        else assets.recordAction(campaign.id, 'source', old.id, 'restore')
        notes.push(`${basename(path)} → ${role} (restored)`)
        names.push(path)
        if ('assetId' in old) importedHashes.add(hash)
        else sourceHashes.add(hash)
        continue
      }
      const libraryRole = (['logo', 'product', 'background', 'ornament', 'audio', 'reference', 'font', 'guide'] as const).find((r) => r === role)
      let libraryAssetId: string | null = null
      let libraryRevisionId: string | null = null
      if (scope !== 'campaign' && campaign.brandId && libraryRole) {
        const imported = await this.deps.library.importAsset({
          brandId: campaign.brandId,
          productId: scope === 'product' ? campaign.productId : null,
          role: libraryRole,
          name,
          alterationRule: role === 'logo' ? 'exact — never regenerate or redraw; placement/size/motion may change' : '',
          filePath: path,
          provenance: { importedFrom: basename(path), importedAt: new Date().toISOString(), campaignId: campaign.id }
        })
        libraryAssetId = imported.asset.id
        libraryRevisionId = imported.revision.id
        if (role === 'logo' || role === 'font') this.deps.library.approveRevision(imported.revision.id)
        store.setLibraryPins(campaign.id, { ...this.context(projectId).campaign.libraryPins, [imported.asset.id]: imported.revision.id })
      }
      if (renderable && role !== 'font' && role !== 'guide') {
        const [result] = await this.deps.media.importFiles(projectId, [path])
        if (!result?.ok || !result.asset) {
          notes.push(`${basename(path)}: ${result?.error?.message ?? 'import failed'}`)
          failed.push(path)
          continue
        }
        assets.upsert({
          assetId: result.asset.id,
          campaignId: campaign.id,
          role,
          slot: null,
          name,
          source: libraryRevisionId ? 'library' : 'import',
          libraryAssetId,
          libraryRevisionId,
          jobId: null
        })
        notes.push(`${basename(path)} → ${role}`)
        names.push(path)
        importedHashes.add(hash)
      } else {
        // Originals that the media probe cannot handle (SVG, PDF, fonts, PSD):
        // preserved byte-exact as source attachments, never flattened.
        const attachment = await this.pipeline.preserveSource(projectPath, path)
        store.addSourceAttachment({
          campaignId: campaign.id,
          sha256: attachment.sha256,
          originalName: basename(path),
          mime: attachment.mime,
          relPath: attachment.relPath,
          ownerScope: scope,
          libraryAssetId
        })
        notes.push(
          role === 'font'
            ? `${basename(path)} → brand font${libraryRevisionId ? ' (saved to the brand library)' : ''}`
            : role === 'guide'
              ? `${basename(path)} → brand guide (reference only; never included in exports)`
              : `${basename(path)} kept as an original source file`
        )
        names.push(path)
        sourceHashes.add(hash)
      }
    }
    return { notes, names, failed, duplicates }
  }

  async importPaths(projectId: string, paths: string[], sendBriefTurn = true): Promise<string> {
    const walked = await walkImportPaths(paths)
    const groups = new Map<string, { role: string; scope: 'brand' | 'product' | 'campaign'; paths: string[] }>()
    const skipped = [...walked.skipped]
    for (const file of walked.files) {
      const result = classifyImport(file.name, file.relPath)
      if ('skip' in result) {
        skipped.push({ path: file.absPath, reason: result.skip })
        continue
      }
      const key = `${result.role}:${result.scope}`
      const group = groups.get(key) ?? { role: result.role, scope: result.scope, paths: [] }
      group.paths.push(file.absPath)
      groups.set(key, group)
    }
    const counts = new Map<string, number>()
    const briefTexts: string[] = []
    let briefChars = 0
    for (const group of groups.values()) {
      const imported = await this.importAssetGroup(projectId, group.role === 'brief' ? 'reference' : group.role, group.scope, group.paths)
      if (imported.names.length) counts.set(group.role, (counts.get(group.role) ?? 0) + imported.names.length)
      for (const failed of imported.failed) skipped.push({ path: failed, reason: 'import failed' })
      for (const duplicate of imported.duplicates) skipped.push({ path: duplicate, reason: 'already imported' })
      if (group.role === 'brief') {
        for (const path of imported.names) {
          if (!/\.(txt|md)$/i.test(path) || briefChars >= 20_000) continue
          const content = await readFile(path, 'utf8')
          const part = content.slice(0, 20_000 - briefChars)
          if (part) briefTexts.push(part)
          briefChars += part.length
        }
      }
    }
    const folderCount = paths.filter((path) => statSync(path).isDirectory()).length
    const importedCount = [...counts.values()].reduce((sum, count) => sum + count, 0)
    const countText = [...counts.entries()].map(([role, count]) => `${role} ${count}`).join(', ')
    const skippedReasons = [...new Set(skipped.map((item) => item.reason))].join(', ')
    this.notify(projectId, `Imported ${importedCount} ${importedCount === 1 ? 'file' : 'files'}${folderCount ? ` from ${folderCount} ${folderCount === 1 ? 'folder' : 'folders'}` : ''}${countText ? ` — ${countText}` : ''}. Skipped ${skipped.length}${skipped.length ? ` (${skippedReasons})` : ''}.`)
    this.changed(projectId, 'assets')
    const briefText = briefTexts.join('\n\n').slice(0, 20_000)
    if (briefText) {
      if (sendBriefTurn) await this.sendMessage(projectId, briefText, [], [], false)
      else {
        const { store, campaign } = this.context(projectId)
        store.appendMessage(campaign.id, { role: 'user', text: briefText, meta: {} })
        this.changed(projectId, 'message')
      }
    }
    return briefText
  }

  // -------------------------------------------------------------------------
  // Brief / interview

  async updateBrief(projectId: string, brief: CampaignBrief, expectedRevision: number): Promise<CampaignState> {
    const { store, campaign } = this.context(projectId)
    store.updateBrief(campaign.id, campaignBriefSchema.parse(brief), expectedRevision)
    this.changed(projectId, 'brief')
    return this.state(projectId)
  }

  /** Supplied assets with media facts, in the order #tokens are assigned (renderer uses the same). */
  private mentionables(projectId: string) {
    return [
      ...this.pipeline.suppliedAssets(projectId),
      ...this.brandFonts(projectId).map((font) => ({ assetId: `font:${font.libraryRevisionId}`, name: font.family, role: 'font', source: 'library', mediaKind: 'font' }))
    ]
  }

  /** "#token = asset …" lines for every #mention in the given texts. */
  private mentionLines(projectId: string, ...texts: string[]): string[] {
    return mentionPromptLines(resolveMentions(texts.join('\n'), this.mentionables(projectId)))
  }

  private assetLines(projectId: string): string[] {
    const { store, campaign } = this.context(projectId)
    const supplied = [...mentionTokens(this.mentionables(projectId))]
    return [
      ...supplied.map(([token, a]) => `${a.role}: #${token} — ${a.name} (${describeAssetMedia(a)}), ${a.source}`),
      ...store.listSourceAttachments(campaign.id).filter((s) => !this.context(projectId).assets.removalState(campaign.id, 'source').has(s.id)).map((s) => `source file: ${s.originalName} (${s.mime})`),
      ...this.brandFonts(projectId).map((f) => `brand font: ${f.family}`)
    ]
  }

  async sendMessage(
    projectId: string,
    text: string,
    selection: string[],
    attachments: Array<{ name: string; mime: string; bytes: Uint8Array; source?: 'user' | 'app' }> = [],
    detectPaths = true
  ): Promise<CampaignState> {
    const { store, campaign, projectPath } = this.context(projectId)
    const saved = await Promise.all(attachments.map((a) => saveChatImage(projectPath, a)))
    store.appendMessage(campaign.id, {
      role: 'user',
      text,
      meta: {
        ...(selection.length ? { targetIds: selection } : {}),
        ...(saved.length ? { attachments: saved.map((f, i) => ({ file: f, name: attachments[i]!.name, source: attachments[i]!.source ?? 'user' })) } : {})
      }
    })
    let latest = text
    const candidates = detectPaths ? extractLocalPathCandidates(text) : []
    const existing: string[] = []
    // Facts about what the app already did with this message, so the agent's
    // reply never contradicts it (e.g. "you should see a confirmation prompt").
    const appNotes: string[] = []
    for (const candidate of candidates) {
      const expanded = candidate.startsWith('~/') ? join(homedir(), candidate.slice(2)) : candidate
      if (existsSync(expanded)) existing.push(expanded)
      else {
        this.notify(projectId, `I couldn't find: ${candidate}`)
        appNotes.push(`This pasted path does not exist, so nothing was imported from it: ${candidate}`)
      }
    }
    if (existing.length) {
      const unique = [...new Set(existing)]
      if (await this.deps.confirmImport(unique)) {
        for (const path of unique) this.deps.pathAuthorizer.addRoot(realpathSync(path))
        const briefText = await this.importPaths(projectId, unique, false)
        appNotes.push(`The user already confirmed, and the app has ALREADY imported, the pasted path(s): ${unique.map((path) => basename(path)).join(', ')}. The imported files are in the supplied assets list now. The import is finished; do not say a confirmation or import is pending.`)
        if (briefText) appNotes.push(`Imported brief text:\n${briefText}`)
      } else {
        this.notify(projectId, 'Skipped importing the paths in your message.')
        appNotes.push('The user declined importing the pasted path(s); nothing was imported from them.')
      }
    }
    const webLinks = detectPaths ? extractWebLinks(text) : []
    const unknownMentions = resolveMentions(text, this.mentionables(projectId)).unknown
    if (unknownMentions.length) {
      const note = unknownMentionNote(unknownMentions)!
      this.notify(projectId, note)
      appNotes.push(`${note} Do not treat those as files.`)
    }
    if (webLinks.length) appNotes.push(`The app did not open or download these web links (it cannot): ${webLinks.join(', ')}. If the user wanted assets from them, ask them to save the files locally and drop them on the Brief pane or paste the local path; if a link is just a destination/CTA URL, treat it as information.`)
    if (appNotes.length) latest = `${text}${APP_NOTE_MARK}${appNotes.join('\n')}`
    const images = this.visibleImages(projectId)
    this.changed(projectId, 'message')

    if (/^\s*(undo( that| it| last( change)?)?|revert( that)?)\s*[.!]?\s*$/i.test(text)) {
      if (store.listDeliverables(campaign.id).length === 0 && campaign.stage === 'concepts') this.undoConcept(projectId)
      else this.undo(projectId)
      return this.state(projectId)
    }
    const hasDocuments = store.listDeliverables(campaign.id).length > 0
    if (!hasDocuments && campaign.stage !== 'masters') {
      if (/^\s*(go|propose( concepts)?|let'?s see concepts|show me concepts)\s*[.!]?\s*$/i.test(text) && campaign.brief.readyForConcepts) {
        return this.proposeConcepts(projectId, 3)
      }
      const conceptHeads = headsOf(store.listConcepts(campaign.id)).filter((concept) => concept.status !== 'rejected')
      if (conceptHeads.length) {
        const proposal = await this.withBusy(projectId, 'Revising concepts…', () => this.conceptTurn(projectId, latest, images))
        if (proposal) return this.proposeConcepts(projectId, proposal.count, proposal.direction)
      } else {
        await this.withBusy(projectId, images.some((i) => i.label.startsWith('User')) ? 'Looking at your screenshot…' : images.length ? 'Looking at the campaign…' : 'Thinking about your brief…', () => this.interviewTurn(projectId, latest, images))
      }
    } else {
      const outcome = await this.withBusy(projectId, images.some((i) => i.label.startsWith('User')) ? 'Looking at your screenshot…' : images.length ? 'Looking at the campaign…' : 'Working out the change…', () => this.editTurn(projectId, latest, selection, images))
      if (outcome?.redesign) {
        // Runs after the edit turn released the busy lock; the new masters replace
        // the current ones by themselves (same path as “Remake masters”).
        const { conceptId, direction, only } = outcome.redesign
        void this.produceMasters(projectId, conceptId, true, direction, only ?? null).catch((error: unknown) => {
          this.notify(projectId, `The redesign could not start: ${error instanceof Error ? error.message : String(error)}`, 'error')
        })
      }
    }
    return this.state(projectId)
  }

  private async interviewTurn(projectId: string, latest: string, images: Array<{ path: string; label: string }> = []): Promise<void> {
    const { store, campaign } = this.context(projectId)
    const messages = store.listMessages(campaign.id)
    const transcript = transcriptText(messages.slice(0, -1))
    const assets = this.assetLines(projectId)
    const mentions = this.mentionLines(projectId, latest, campaign.brief.artDirection)
    // One bounded retry: a provider-queue stall (seen live) should not lose the turn.
    const ask = () =>
      images.length
        ? this.vision(interviewSystemPrompt(), `${interviewUserPrompt({ brief: campaign.brief, transcript, assets, latest, mentions })}\n\nThe user attached ${images.length} image(s); look at them.`, images, { temperature: 0.5, maxTokens: 2000, model: this.fastModel })
        : this.deps.llm.submitAndWait(
            this.fastModel,
            interviewSystemPrompt(),
            interviewUserPrompt({ brief: campaign.brief, transcript, assets, latest, mentions }),
            { temperature: 0.5, maxTokens: 2000, timeoutMs: 3 * 60_000 }
          )
    const reply = await ask().catch((error: unknown) => {
      if (!/timed out/i.test(String(error))) throw error
      this.deps.logger.warn('Interview turn timed out; retrying once')
      return ask()
    })
    if (reply.truncated) throw new AppError('INVALID_OUTPUT', 'The interviewer reply was cut off')
    store.appendMessage(campaign.id, { role: 'assistant', text: reply.output.trim(), meta: { kind: 'interview', model: this.fastModel } })
    this.changed(projectId, 'message')

    // Separate, validated extraction pass (spec §3.2).
    const full = transcriptText(store.listMessages(campaign.id), 80)
    const fresh = this.context(projectId).campaign
    try {
      const extracted = await this.deps.llm.submitJsonWithRetry(
        this.fastModel,
        extractionSystemPrompt(),
        extractionUserPrompt(fresh.brief, full, assets, this.mentionLines(projectId, full, fresh.brief.artDirection)),
        zodParser(campaignBriefSchema),
        { temperature: 0, maxTokens: 6000, timeoutMs: 5 * 60_000 }
      )
      const now = this.context(projectId).campaign
      if (now.revision === fresh.revision) {
        // Keep deliberate user edits: brand/product names are identity.
        const brief = fillPlacementPresetIds({
          ...extracted.data,
          brand: fresh.brief.brand || extracted.data.brand,
          product: fresh.brief.product || extracted.data.product,
          // Art direction only ever accumulates: earlier instructions are never dropped.
          artDirection: mergeArtDirection(fresh.brief.artDirection, extracted.data.artDirection)
        })
        store.updateBrief(campaign.id, brief, fresh.revision)
        this.deps.logger.info('Brief extracted', { model: this.fastModel })
      }
    } catch (error) {
      this.deps.logger.warn('Brief extraction failed', { model: this.fastModel, error: String(error) })
      store.appendMessage(campaign.id, { role: 'system', text: 'I could not update the structured brief from that answer; the conversation is saved and you can edit the brief directly.', meta: { kind: 'error' } })
    }
    this.changed(projectId, 'brief')
  }

  // -------------------------------------------------------------------------
  // Vision (screenshots in chat)

  /** Serves a chat screenshot: content-addressed name inside the open project only. */
  chatAttachmentFile(projectId: string, file: string): string {
    if (!/^[a-f0-9]{16}\.(png|jpg|webp)$/.test(file)) throw new AppError('NOT_FOUND', 'Not a chat attachment')
    const { projectPath } = this.context(projectId)
    return join(projectPath, 'chat-attachments', file)
  }

  /**
   * Images for this turn: everything attached to the latest user message plus
   * the user's own screenshots from the previous few messages, so a follow-up
   * ("you can't see it?") still carries the picture. Labelled for the model.
   */
  private visibleImages(projectId: string): Array<{ path: string; label: string }> {
    const { store, campaign, projectPath } = this.context(projectId)
    const users = store.listMessages(campaign.id).filter((m) => m.role === 'user').slice(-4)
    const latest = users.at(-1)
    const out: Array<{ path: string; label: string }> = []
    const seen = new Set<string>()
    const push = (file: string, label: string) => {
      if (seen.has(file) || out.length >= 8) return
      seen.add(file)
      out.push({ path: join(projectPath, 'chat-attachments', file), label })
    }
    for (const a of latest?.meta.attachments ?? []) push(a.file, a.source === 'app' ? a.name : `User screenshot (this message): ${a.name}`)
    for (const m of users.slice(0, -1).reverse()) {
      for (const a of m.meta.attachments ?? []) if (a.source !== 'app') push(a.file, `User screenshot from an earlier message ("${m.text.slice(0, 60)}")`)
    }
    return out
  }

  private async vision(
    system: string,
    prompt: string,
    images: Array<{ path: string; label: string }>,
    opts: { temperature: number; maxTokens: number; model?: string }
  ): Promise<{ output: string; truncated: boolean }> {
    const endpoint = 'openrouter/router/vision'
    const image_urls = await Promise.all(images.map((i) => this.deps.adapter.uploadFile(i.path)))
    prompt = `${prompt}\n\nYou CAN see the ${images.length} attached image(s), in this order:\n${images.map((i, n) => `${n + 1}. ${i.label}`).join('\n')}\nLook at them carefully and refer to what you actually see. Never say you cannot see images.`
    const { requestId } = await this.deps.adapter.submit(endpoint, {
      model: opts.model ?? this.model,
      system_prompt: system,
      prompt,
      image_urls,
      // No `temperature`: anthropic/claude-opus-5 rejects it through the router
      // ("temperature is deprecated for this model", verified live 2026-09-30).
      max_tokens: opts.maxTokens
    })
    const deadline = Date.now() + 4 * 60_000
    while ((await this.deps.adapter.status(endpoint, requestId)).phase !== 'completed') {
      if (Date.now() > deadline) throw new AppError('CONFLICT', 'Request timed out after 4 minutes')
      await new Promise((r) => setTimeout(r, 1200))
    }
    const raw = await this.deps.adapter.result(endpoint, requestId)
    const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const data = root['data'] && typeof root['data'] === 'object' ? (root['data'] as Record<string, unknown>) : root
    if (typeof data['output'] !== 'string') throw new AppError('INVALID_OUTPUT', 'The vision model returned no text')
    return { output: data['output'], truncated: false }
  }

  private async visionJson<T>(system: string, prompt: string, images: Array<{ path: string; label: string }>, schema: z.ZodType<T>): Promise<{ data: T }> {
    let last = ''
    for (let attempt = 0; attempt < 2; attempt++) {
      const { output } = await this.vision(
        system,
        attempt === 0 ? prompt : `${prompt}\n\nYour previous answer failed validation: ${last}\nRespond with only valid JSON.`,
        images,
        { temperature: 0, maxTokens: 2000 }
      )
      const parsed = parseJson(output, schema)
      if (parsed.success) return { data: parsed.data }
      last = parsed.error
    }
    throw new AppError('INVALID_OUTPUT', `The model's answer did not match the edit format: ${last}`)
  }

  // -------------------------------------------------------------------------
  // Concepts

  private undoConcept(projectId: string): void {
    const { store, campaign } = this.context(projectId)
    const all = store.listConcepts(campaign.id)
    const head = headsOf(all).filter((concept) => concept.revisionOf)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || (b.version ?? 1) - (a.version ?? 1))[0]
    const previous = head ? historyOf(head, all)[1] : undefined
    if (!head || !previous) {
      this.notify(projectId, 'There is no concept revision to undo.')
      return
    }
    const restored = { ...head, ...Object.fromEntries(conceptContentFields.map((field) => [field, previous[field]])),
      whyItFits: previous.whyItFits,
      revisionNote: `Undid: ${head.revisionNote ?? 'last revision'}`.slice(0, 200), revisionSource: 'undo' as const }
    try {
      const revised = store.reviseConcept(campaign.id, head.id, conceptSchema.parse(restored))
      store.appendMessage(campaign.id, { role: 'assistant', text: `Undid the last revision of “${head.title}”.`,
        meta: { kind: 'concept-revision', conceptId: revised.id, version: revised.version ?? 1 } })
      this.changed(projectId, 'concepts')
    } catch (error) {
      this.notify(projectId, `Could not undo the concept revision: ${error instanceof Error ? error.message : String(error)}`, 'error')
    }
  }

  /**
   * Hand edit of a concept's copy from its card (no model call). Writes a new
   * immutable version exactly like a chat revision; a no-op edit writes nothing.
   */
  editConcept(projectId: string, conceptId: string, patch: ConceptEditPatch): CampaignState {
    const { store, campaign } = this.context(projectId)
    if (this.busy.has(projectId)) throw new AppError('CONFLICT', `Still working on: ${this.busy.get(projectId)}`)
    if (store.listDeliverables(campaign.id).length > 0) {
      throw new AppError('CONFLICT', 'The masters are already made from this concept; ask for copy changes in chat instead')
    }
    const all = store.listConcepts(campaign.id)
    const target = all.find((concept) => concept.id === conceptId)
    if (!target) throw new AppError('NOT_FOUND', 'Concept not found')
    if (isSuperseded(target, all)) throw new AppError('CONFLICT', 'This concept has a newer version; edit its current card')
    if (target.status === 'rejected') throw new AppError('CONFLICT', 'This concept was set aside; it can no longer be edited')
    const clean = Object.fromEntries(Object.entries(conceptEditPatchSchema.parse(patch)).filter(([, value]) => value !== undefined))
    const merged = conceptSchema.parse({ ...target, ...clean, revisionNote: 'Edited by hand', revisionSource: 'hand' })
    if (diffConceptFields(target, merged).length === 0) return this.state(projectId)
    store.reviseConcept(campaign.id, target.id, merged)
    this.changed(projectId, 'concepts')
    return this.state(projectId)
  }

  private async conceptTurn(projectId: string, latest: string, images: Array<{ path: string; label: string }>): Promise<{ count: number; direction: string } | null> {
    const { store, campaign } = this.context(projectId)
    const heads = headsOf(store.listConcepts(campaign.id)).filter((concept) => concept.status !== 'rejected')
    const selected = heads.find((concept) => concept.status === 'selected')
    const prompt = conceptRevisionUserPrompt({ brief: campaign.brief, concepts: heads,
      selectedId: selected?.id ?? null, transcript: transcriptText(store.listMessages(campaign.id).slice(0, -1)),
      latest, assets: this.assetLines(projectId), mentions: this.mentionLines(projectId, latest, campaign.brief.artDirection) })
    const result = images.length
      ? await this.visionJson(conceptRevisionSystemPrompt(), prompt, images, conceptRevisionIntentSchema)
      : await this.deps.llm.submitJsonWithRetry(this.model, conceptRevisionSystemPrompt(), prompt,
        zodParser(conceptRevisionIntentSchema), { temperature: 0, maxTokens: 4000, timeoutMs: 5 * 60_000 })
    const intent = result.data
    if (intent.kind === 'propose') {
      store.appendMessage(campaign.id, { role: 'assistant', text: intent.reply, meta: { kind: 'status' } })
      this.changed(projectId, 'message')
      return { count: intent.count, direction: intent.direction }
    }
    if (intent.kind !== 'revise') {
      store.appendMessage(campaign.id, { role: 'assistant', text: intent.reply, meta: { kind: intent.kind === 'question' ? 'question' : 'status' } })
      this.changed(projectId, 'message')
      return null
    }
    const fresh = this.context(projectId)
    const currentHeads = headsOf(fresh.store.listConcepts(fresh.campaign.id))
    const target = currentHeads.find((concept) => concept.id === intent.conceptId && concept.status !== 'rejected')
    if (!target) {
      this.notify(projectId, 'The concept changed while I was working. Please retry your revision.', 'error')
      return null
    }
    const merged = conceptSchema.parse({ ...target, ...intent.changes, revisionNote: intent.note, revisionSource: 'chat' })
    if (diffConceptFields(target, merged).length === 0 && target.whyItFits === merged.whyItFits) {
      store.appendMessage(campaign.id, { role: 'assistant', text: `${intent.reply} (no change was needed)`, meta: { kind: 'status' } })
      this.changed(projectId, 'message')
      return null
    }
    try {
      const revised = store.reviseConcept(campaign.id, target.id, merged)
      store.appendMessage(campaign.id, { role: 'assistant', text: intent.reply,
        meta: { kind: 'concept-revision', conceptId: revised.id, version: revised.version ?? 1 } })
      this.changed(projectId, 'concepts')
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'CONFLICT') throw error
      this.notify(projectId, 'The concept changed while I was working. Please retry your revision.', 'error')
    }
    return null
  }

  async proposeConcepts(projectId: string, count: number, direction = ''): Promise<CampaignState> {
    await this.withBusy(projectId, `Developing ${count} concepts…`, async () => {
      const { store, campaign } = this.context(projectId)
      const notes = brandNotesFor(null, this.brandNotes(projectId))
      const result = await this.deps.llm.submitJsonWithRetry(
        this.model,
        conceptSystemPrompt(),
        `${conceptUserPrompt(campaign.brief, count, notes, this.assetLines(projectId), this.mentionLines(projectId, campaign.brief.artDirection, direction))}${direction ? `\n\nAdditional direction for these new concepts:\n<project_data>\n${direction}\n</project_data>` : ''}`,
        zodParser(conceptListSchema),
        { temperature: 0.8, maxTokens: 12000, timeoutMs: 8 * 60_000 }
      )
      const now = new Date().toISOString()
      const concepts: Concept[] = result.data.concepts.slice(0, count).map((c) =>
        conceptSchema.parse({ ...c, id: randomUUID(), status: 'proposed', createdAt: now })
      )
      // Spoken / on-screen copy only makes claims the brief approved.
      for (const c of concepts) {
        c.voScript = await this.claimSafe(projectId, c.voScript, 'voiceover script')
        c.subhead = await this.claimSafe(projectId, c.subhead, 'subhead')
        c.headline = await this.claimSafe(projectId, c.headline, 'headline')
      }
      store.addConcepts(campaign.id, concepts)
      store.setStage(campaign.id, 'concepts')
      store.appendMessage(campaign.id, {
        role: 'assistant',
        text: `Here are ${concepts.length} directions: ${concepts.map((c) => `“${c.title}”`).join(', ')}. Pick one and I'll build a polished master still${campaign.brief.wantsVideo === false ? '' : ' and a representative motion version'} for approval.`,
        meta: { kind: 'status' }
      })
    })
    this.changed(projectId, 'concepts')
    return this.state(projectId)
  }

  /**
   * Copy may only make claims the brief approved: flagged superlatives /
   * comparisons / numbers not in the claims list are rewritten out with ONE
   * repair call. The original stays when the repair fails or is no better.
   */
  async claimSafe(projectId: string, text: string, what: string): Promise<string> {
    const { campaign } = this.context(projectId)
    const bad = unsupportedClaims(text, campaign.brief)
    if (!text.trim() || !bad.length) return text
    try {
      const out = await this.deps.llm.submitAndWait(
        this.fastModel,
        `You edit advertising copy for claim compliance. Remove or rephrase ONLY the listed claims, which the client has not approved; describe the product concretely instead. Keep the idea, length (±2 words), brand name, CTA and rhythm. ${claimRule(campaign.brief)} Output ONLY the new ${what}, nothing else.`,
        `Unapproved claims: ${bad.map((b) => `“${b}”`).join(', ')}\n${what}:\n${text}`,
        { temperature: 0.3, maxTokens: 400, timeoutMs: 2 * 60_000 }
      )
      const fixed = out.output.trim().replace(/^["“]|["”]$/g, '')
      if (!fixed || unsupportedClaims(fixed, campaign.brief).length >= bad.length) return text
      this.deps.logger.info('Copy claim repair', { what, removed: bad })
      return fixed
    } catch (error) {
      this.deps.logger.warn('Copy claim repair failed', { error: String(error) })
      return text
    }
  }

  private brandNotes(projectId: string): string {
    const { campaign } = this.context(projectId)
    const lines: string[] = []
    if (campaign.brief.brand.toLowerCase() === 'fal') {
      lines.push(
        'fal brand guide: Focal (medium) headlines, HAL Timezone supporting type; purple is the primary accent (also blue, turquoise, green families); signature "glitch dust" = small square pixel nodes of one size clustering and tapering into open space; dithering artifacts; clean dark or light fields. The app draws the real fal logo, live type and glitch dust itself — generated imagery must contain none of them.'
      )
    }
    if (campaign.brief.artDirection) lines.push(`Art direction: ${campaign.brief.artDirection}`)
    return lines.join('\n')
  }

  selectConcept(projectId: string, conceptId: string): CampaignState {
    const { store, campaign } = this.context(projectId)
    const concept = store.selectConcept(conceptId)
    store.approve({ campaignId: campaign.id, subject: 'concept', subjectId: concept.id, revision: 0, note: 'Selected in app' })
    store.appendMessage(campaign.id, { role: 'assistant', text: `“${concept.title}” selected. Press “Make the master” when you're ready and I'll generate the imagery, footage and sound.`, meta: { kind: 'status' } })
    this.changed(projectId, 'concepts')
    return this.state(projectId)
  }

  async produceMasters(projectId: string, conceptId: string, again = false, direction?: string, only: 'still' | 'motion' | null = null): Promise<CampaignState> {
    await this.withBusy(projectId, again ? 'Designing a different master (2–3 min)…' : 'Designing the master (2–3 min)…', async () => {
      const { store, campaign } = this.context(projectId)
      const concept = store.listConcepts(campaign.id).find((c) => c.id === conceptId)
      if (!concept) throw new AppError('NOT_FOUND', 'Concept not found')
      if (!headsOf(store.listConcepts(campaign.id)).some((head) => head.id === concept.id)) {
        throw new AppError('CONFLICT', 'This concept has a newer version; select its current card')
      }
      // Idempotent: while a run for this concept is still producing (or its
      // masters exist), a repeated request never pays for a second run.
      const inFlight = this.pipeline.activeRunFor(projectId, concept.id, again)
      if (inFlight) {
        store.appendMessage(campaign.id, { role: 'assistant', text: `“${concept.title}” is already ${inFlight === 'producing' ? 'in production — the masters will appear when the jobs finish' : 'produced — ask for changes in chat, or pick another concept'}.`, meta: { kind: 'status' } })
        return
      }
      if (concept.status !== 'selected') store.selectConcept(concept.id)
      const submitted = direction ? await this.pipeline.startMasterRun(projectId, concept, { direction, ...(only ? { only } : {}) }) : await this.pipeline.startMasterRun(projectId, concept)
      store.setStage(campaign.id, 'masters')
      store.appendMessage(campaign.id, {
        role: 'assistant',
        text: `Production started: ${submitted.join(', ')}. Masters will appear here as the jobs finish — you can keep chatting meanwhile.`,
        meta: { kind: 'status' }
      })
    })
    this.changed(projectId, 'jobs')
    return this.state(projectId)
  }

  private async onJobComplete(event: CompletionEvent): Promise<void> {
    if (this.deps.session.openProjectId() !== event.projectId) return
    await this.pipeline.onJobComplete(event)
  }

  // -------------------------------------------------------------------------
  // Approvals and deliverables

  approve(projectId: string, input: { subject: 'concept' | 'master-still' | 'master-motion' | 'deliverable'; subjectId: string; revision: number; note: string }): CampaignState {
    const { store, campaign } = this.context(projectId)
    store.approve({ campaignId: campaign.id, ...input })
    const masters = store.listDeliverableViews(campaign.id).filter((d) => d.isMaster)
    if (masters.length && masters.every((m) => m.approvedRevision !== null) && campaign.stage === 'masters') {
      store.setStage(campaign.id, 'deliverables')
      store.appendMessage(campaign.id, { role: 'assistant', text: 'Masters approved. Choose the placements (the brief’s picks are pre-selected) and press “Build deliverables”.', meta: { kind: 'status' } })
    }
    this.changed(projectId, 'approval')
    return this.state(projectId)
  }

  async buildDeliverables(
    projectId: string,
    input: { presetIds: string[]; custom: Array<{ platform: string; placement: string; kind: 'static' | 'video'; width: number; height: number }>; versions: string[] }
  ): Promise<CampaignState> {
    await this.withBusy(projectId, 'Adapting the masters to every placement…', async () => {
      const { store, campaign } = this.context(projectId)
      const views = store.listDeliverableViews(campaign.id)
      const stillMaster = views.find((d) => d.isMaster && d.kind === 'static')
      const motionMaster = views.find((d) => d.isMaster && d.kind === 'video')
      const presets = [
        ...input.presetIds.map((id) => {
          const p = findPreset(id)
          if (!p) throw new AppError('INVALID_INPUT', `Unknown placement preset ${id}`)
          return p
        }),
        ...input.custom.map((c) => customPreset(c))
      ]
      const versions = input.versions.length ? input.versions : ['A']
      const existing = store.listDeliverables(campaign.id).filter((d) => !d.isMaster)
      const alternates = versions.length > 1 ? await this.alternateCopy(projectId, versions.slice(1)) : {}
      let made = 0
      const skipped: string[] = []
      for (const preset of presets) {
        for (const kind of preset.kinds) {
          const master = kind === 'static' ? stillMaster : motionMaster
          if (!master) {
            skipped.push(`${preset.label} (${kind}: no ${kind === 'static' ? 'still' : 'motion'} master)`)
            continue
          }
          if (master.approvedRevision === null) {
            skipped.push(`${preset.label} (master not approved yet)`)
            continue
          }
          for (const version of versions) {
            if (existing.some((d) => d.presetId === preset.id && d.kind === kind && d.creativeVersion === version && d.width === preset.width && d.height === preset.height)) continue
            const deliverableId = randomUUID()
            const documentId = randomUUID()
            const masterDoc = store.getDocumentRevision(master.documentId, master.approvedRevision).doc
            const ratioClass = ratioClassOf(preset.width, preset.height)
            const doc = await this.pipeline.deriveForOutput(projectId, masterDoc, master.approvedRevision, {
              compositionId: documentId,
              deliverableId,
              ratioClass,
              output: {
                kind,
                width: preset.width,
                height: preset.height,
                fps: masterDoc.output.fps,
                duration: kind === 'video' ? masterDoc.output.duration : 0,
                safeArea: preset.safeArea
              }
            }, version === 'A' ? null : alternates[version] ?? null)
            const deliverable: Deliverable = {
              id: deliverableId,
              campaignId: campaign.id,
              label: `${preset.platform} ${preset.placement}${preset.kinds.length > 1 ? (kind === 'static' ? ' still' : ' video') : ''} ${preset.width}×${preset.height}${versions.length > 1 ? ` · ${version}` : ''}`,
              platform: preset.platform,
              placement: preset.placement,
              presetId: preset.status === 'custom' ? null : preset.id,
              rules: preset,
              kind,
              width: preset.width,
              height: preset.height,
              ratioClass,
              duration: kind === 'video' ? masterDoc.output.duration : 0,
              creativeVersion: version,
              isMaster: false,
              documentId,
              sort: existing.length + made
            }
            store.addDeliverable(deliverable, doc)
            made++
          }
        }
      }
      if (!stillMaster && !motionMaster) {
        store.appendMessage(campaign.id, {
          role: 'assistant',
          text: 'There are no masters yet, so nothing was built. Your placements are kept — next, pick a concept and make the master; once you approve it, build the deliverables.',
          meta: { kind: 'status' }
        })
        return
      }
      if (made > 0) store.setStage(campaign.id, 'deliverables')
      store.appendMessage(campaign.id, {
        role: 'assistant',
        text: `Built ${made} deliverable${made === 1 ? '' : 's'} from the approved masters${skipped.length ? `. Skipped: ${skipped.join('; ')}` : ''}. Select tiles or just tell me what to change — e.g. “make the logo 10% bigger on all statics”.`,
        meta: { kind: 'status' }
      })
    })
    this.changed(projectId, 'deliverables')
    return this.state(projectId)
  }

  /** Alternate headline/subhead per extra creative version (only when requested). */
  private async alternateCopy(projectId: string, versions: string[]): Promise<Record<string, { headline: string; subhead: string }>> {
    const { store, campaign } = this.context(projectId)
    const concept = store.listConcepts(campaign.id).find((c) => c.status === 'selected')
    if (!concept) return {}
    const schema = z.object({ versions: z.array(z.object({ headline: z.string().min(1), subhead: z.string() })).min(versions.length) })
    const result = await this.deps.llm.submitJsonWithRetry(
      this.model,
      'You write alternate advertising copy variants for A/B testing. Output ONLY JSON {"versions":[{"headline":string,"subhead":string}]}. Keep the concept, CTA and claims; change the hook. Headline ≤ 6 words, subhead ≤ 12 words. Never invent statistics.',
      `Concept: ${concept.title} — ${concept.hook}\nVersion A headline: ${concept.headline}\nVersion A subhead: ${concept.subhead}\nWrite ${versions.length} alternate version(s).`,
      zodParser(schema),
      { temperature: 0.8, maxTokens: 1500, timeoutMs: 3 * 60_000 }
    )
    return Object.fromEntries(versions.map((v, i) => [v, result.data.versions[i]!]))
  }

  async refreshStale(projectId: string, deliverableIds: string[]): Promise<CampaignState> {
    const { store, campaign } = this.context(projectId)
    const views = store.listDeliverableViews(campaign.id)
    const all = store.listDeliverables(campaign.id)
    for (const id of deliverableIds) {
      const view = views.find((v) => v.id === id)
      const d = all.find((x) => x.id === id)
      if (!view || !d || view.status !== 'stale') continue
      const master = views.find((v) => v.isMaster && v.kind === d.kind)
      if (!master) continue
      const rev = master.approvedRevision ?? master.headRevision
      const masterDoc = store.getDocumentRevision(master.documentId, rev).doc
      const current = store.getDocument(d.documentId)
      let doc = await this.pipeline.deriveForOutput(projectId, masterDoc, rev, {
        compositionId: d.documentId,
        deliverableId: d.id,
        ratioClass: d.ratioClass,
        output: current.doc.output
      }, null)
      // Manual (pinned) exceptions survive a refresh.
      const pinned = new Map(current.doc.layers.filter((l) => l.pinned).map((l) => [l.id, l]))
      doc = { ...doc, layers: doc.layers.map((l) => pinned.get(l.id) ?? l) }
      store.commitRevision(d.documentId, current.revision, doc, null)
    }
    this.notify(projectId, `Refreshed ${deliverableIds.length} deliverable(s) from the current master; previous revisions stay in history.`)
    return this.state(projectId)
  }

  // -------------------------------------------------------------------------
  // Edits

  applyEdit(projectId: string, input: { changeSetId: string; request: string; scope: TargetScope; ops: CompositionOpInput[] }): CampaignState {
    const { store, campaign } = this.context(projectId)
    const views = store.listDeliverables(campaign.id)
    const resolution = resolveScope(input.scope, views)
    if (resolution.status !== 'ok') {
      throw new AppError('INVALID_INPUT', resolution.status === 'ambiguous' ? resolution.question : resolution.message)
    }
    const cs = store.applyChangeSet({
      id: input.changeSetId,
      campaignId: campaign.id,
      request: input.request,
      scope: input.scope,
      targetIds: resolution.ids,
      ops: input.ops.map((op) => compositionOpSchema.parse(op)),
      origin: 'editor',
      editorAction: `inspector: ${input.request}`.slice(0, 500)
    })
    this.changed(projectId, 'edit')
    void cs
    return this.state(projectId)
  }

  /**
   * Video assets placed on image/character layers become muted, fit-contain
   * `video` layers with transparency: VP9-alpha WebM as-is, other alpha video
   * re-encoded, green-screen clips keyed (pipeline.overlayVideo). Image ↔ video
   * swaps use the app-only `setLayerMedia` op. Plate/footage layers keep their
   * normal replaceSrc. Returns the rewritten ops and a short user note.
   */
  async prepareDesignOps(projectId: string, documentId: string, ops: DesignOpInput[]): Promise<{ ops: DesignOpInput[]; note: string; videoPlaced: boolean }> {
    const { store, campaign } = this.context(projectId)
    const design = store.getDocument(documentId).doc.design
    if (!design) return { ops, note: '', videoPlaced: false }
    const out: DesignOpInput[] = []
    let note = ''
    let videoPlaced = false
    const overlayRole = (role: string) => role !== 'plate' && role !== 'footage'
    const isVideoDoc = store.listDeliverables(campaign.id).find((d) => d.documentId === documentId)?.kind === 'video'
    // A talking clip on the character layer of a video design: its own voice becomes the VO (one change set with the placement).
    let voice: { ops: DesignOpInput[]; note: string } | null = null
    const useClipVoice = async (clipRevisionId: string, layer: { id: string; role: string; start: number }, name?: string) => {
      if (voice || !isVideoDoc || layer.role !== 'character') return
      try {
        voice = await this.pipeline.characterVoiceOps(projectId, design, clipRevisionId, { id: layer.id, start: layer.start }, name)
      } catch (error) {
        note += ` The clip's own voice could not be used (${error instanceof Error ? error.message : String(error)}); the voiceover is unchanged.`
      }
    }
    for (const op of ops) {
      if (op.op === 'replaceSrc') {
        const layer = design.layers.find((l) => l.id === op.layerId)
        const src = this.pipeline.assetForRevision(projectId, op.revisionId)
        if (layer && src && (layer.kind === 'image' || layer.kind === 'video') && overlayRole(layer.role)) {
          if (src.kind === 'video') {
            const v = await this.pipeline.overlayVideo(projectId, op.revisionId)
            note += v.note
            videoPlaced = true
            out.push({ op: 'setLayerMedia', layerId: op.layerId, kind: 'video', revisionId: v.revisionId, fit: 'contain' })
            await useClipVoice(op.revisionId, { id: layer.id, role: layer.role, start: layer.motion?.start ?? 0 })
            continue
          }
          if (layer.kind === 'video') {
            out.push({ op: 'setLayerMedia', layerId: op.layerId, kind: 'image', revisionId: op.revisionId })
            continue
          }
        }
      }
      if (op.op === 'addLayer' && op.layer.src?.revisionId && overlayRole(op.layer.role)) {
        const src = this.pipeline.assetForRevision(projectId, op.layer.src.revisionId)
        if (src?.kind === 'video') {
          const v = await this.pipeline.overlayVideo(projectId, op.layer.src.revisionId)
          note += v.note
          videoPlaced = true
          const motion = { ...(op.layer.motion ?? { start: 0, end: design.duration }) }
          delete motion.loop
          out.push({ op: 'addLayer', layer: { ...op.layer, kind: 'video', fit: 'contain', src: { ...op.layer.src, revisionId: v.revisionId }, ...(op.layer.motion ? { motion } : {}) } })
          await useClipVoice(op.layer.src.revisionId, { id: op.layer.id, role: op.layer.role, start: op.layer.motion?.start ?? 0 })
          continue
        }
      }
      out.push(op)
    }
    const v = voice as { ops: DesignOpInput[]; note: string } | null
    if (v) {
      out.push(...v.ops)
      note += v.note
    }
    return { ops: out, note: note.trim(), videoPlaced }
  }

  /**
   * WYSIWYG editor commit: one batch of design ops on ONE HyperFrames design
   * document, recorded as an ordinary change set (a `design` composition op,
   * selection scope) so campaignUndo, provenance and approval staleness work
   * unchanged. Compare-and-set on `expectedRevision`; replaying the same
   * `changeSetId` returns the recorded result without re-applying.
   */
  applyDesignOps(projectId: string, input: { changeSetId: string; documentId: string; expectedRevision: number; request: string; ops: DesignOpInput[] }): CampaignState {
    const { store, campaign } = this.context(projectId)
    const owner = store.listDeliverables(campaign.id).find((d) => d.documentId === input.documentId)
    if (!owner) throw new AppError('NOT_FOUND', 'That design is not part of this campaign')
    if (!store.getChangeSet(input.changeSetId) && !store.getDocument(input.documentId).doc.design) {
      throw new AppError('INVALID_INPUT', `${owner.label} is not a HyperFrames design document`)
    }
    try {
      store.applyChangeSet(
        {
          id: input.changeSetId,
          campaignId: campaign.id,
          request: input.request,
          scope: { kind: 'selection', deliverableIds: [owner.id] },
          targetIds: [owner.id],
          ops: [compositionOpSchema.parse({ op: 'design', ops: input.ops })],
          origin: 'editor',
          editorAction: input.request.slice(0, 500)
        },
        { expectedRevisions: { [input.documentId]: input.expectedRevision }, respectPins: false }
      )
    } catch (error) {
      if (error instanceof DesignOpError || error instanceof z.ZodError) {
        throw new AppError('INVALID_INPUT', `That edit could not be applied: ${error.message}`)
      }
      throw error
    }
    this.changed(projectId, 'edit')
    return this.state(projectId)
  }

  // -------------------------------------------------------------------------
  // Advisory VLM legibility / composition QC (renderer-driven, never approval)

  private readonly qcInFlight = new Set<string>()

  /**
   * Judge one exact document revision from the renderer's own renders. At
   * most one row per (document, revision); a failing render gets a bounded
   * auto-fix as ONE undoable change set, compare-and-set on the judged
   * revision, and the resulting revision is re-checked by the runner. After
   * QC_MAX_FIX_ROUNDS fixes the verdict is 'needs-attention'. Errors are
   * recorded once — the runner does not retry them.
   */
  async runQc(
    projectId: string,
    input: { documentId: string; revision: number; images: Array<{ mime: string; bytes: Uint8Array; label?: string }> }
  ): Promise<{ status: 'recorded' | 'stale' | 'duplicate'; check: QcCheck | null }> {
    const key = `${projectId}:${input.documentId}:${input.revision}`
    if (this.qcInFlight.has(key)) return { status: 'duplicate', check: null }
    this.qcInFlight.add(key)
    try {
      const { store, campaign, projectPath } = this.context(projectId)
      const deliverable = store.listDeliverables(campaign.id).find((d) => d.documentId === input.documentId)
      if (!deliverable) throw new AppError('NOT_FOUND', `Document ${input.documentId} is not a deliverable in this campaign`)
      const existing = store.qc.forRevision(input.documentId, input.revision)
      if (existing) return { status: 'duplicate', check: existing }
      const head = store.getDocument(input.documentId)
      if (head.revision !== input.revision) return { status: 'stale', check: null }
      if (input.images.length === 0 || input.images.length > 4) throw new AppError('INVALID_INPUT', 'QC needs 1–4 renders')
      const history = store.qc.listForDocument(input.documentId)
      const round = qcRoundFor(history, input.revision)
      const files = await Promise.all(input.images.map((image) => saveQcImage(projectPath, image)))
      const base = { campaignId: campaign.id, documentId: input.documentId, revision: input.revision, round, model: `${this.model} · ${QC_PROMPT_VERSION}`, images: files }
      const appendFinalStatus = (check: QcCheck): void => {
        if (check.verdict === 'fixed') return
        const fixed = history.filter((item) => item.verdict === 'fixed' && item.revision >= input.revision - round && item.revision < input.revision)
        const fixedIssues = new Set(fixed.flatMap((item) => item.issues.map((issue) => `${issue.layer}:${issue.problem}`)))
        let text: string | null = null
        if (check.verdict === 'pass' && fixed.length) {
          const count = fixedIssues.size || fixed.length
          text = `Legibility check fixed ${count} issue${count === 1 ? '' : 's'} on ${deliverable.label} (undoable).`
        } else if (check.verdict === 'needs-attention') {
          text = `Legibility check: ${deliverable.label} needs attention — ${firstIssueText(check.issues) || 'review the composition'}.`
        } else if (check.verdict === 'error') {
          text = `Legibility check: ${deliverable.label} could not be checked — ${firstIssueText(check.issues)}.`
        }
        if (text) store.appendMessage(campaign.id, { role: 'assistant', text, meta: { kind: 'status' } })
      }
      // Identical content was already judged (e.g. the user undid an auto-fix):
      // reuse that verdict and never re-apply a fix the user reverted.
      const same = [...history].reverse().find((c) => c.verdict !== 'error' && store.getDocumentRevision(input.documentId, c.revision).contentHash === head.contentHash)
      if (same) {
        const check = store.qc.insert({ ...base, verdict: same.verdict === 'pass' ? 'pass' : 'needs-attention', score: same.score, issues: same.issues, fixChangeSetId: null })
        appendFinalStatus(check)
        this.changed(projectId, 'qc')
        return { status: 'recorded', check }
      }
      let check: QcCheck
      try {
        const { data } = await this.visionJson(
          qcSystemPrompt(),
          qcUserPrompt({ label: deliverable.label, round, layers: qcLayerSummary(head.doc), artDirection: campaign.brief.artDirection }),
          files.map((file, i) => ({ path: join(projectPath, 'qc', file), label: input.images[i]?.label ?? `App render of ${deliverable.label} r${input.revision}` })),
          qcResultSchema
        )
        // Art direction is advisory only: never blocking, never auto-fixed.
        data.issues = data.issues.map((issue) => /art[- ]?direction/i.test(issue.layer) ? { ...issue, layer: 'art-direction', problem: 'other' as const, severity: 'minor' as const } : issue)
        const decision = decideQc(data, round, head.doc)
        if (decision.kind === 'fix') {
          const changeSetId = `qc-fix-${input.documentId}-r${input.revision}`
          try {
            const cs = store.applyChangeSet(
              {
                id: changeSetId,
                campaignId: campaign.id,
                request: 'Auto legibility fix (QC)',
                scope: { kind: 'selection', deliverableIds: [deliverable.id] },
                targetIds: [deliverable.id],
                ops: decision.ops,
                origin: 'agent'
              },
              { expectedRevisions: { [input.documentId]: input.revision }, respectPins: true }
            )
            if (Object.keys(cs.after).length === 0) {
              check = store.qc.insert({ ...base, verdict: 'needs-attention', score: data.score, issues: data.issues, fixChangeSetId: null })
            } else {
              check = store.qc.insert({ ...base, verdict: 'fixed', score: data.score, issues: data.issues, fixChangeSetId: cs.id })
            }
          } catch (error) {
            // The document moved on while we judged it: the new head gets its own check.
            if (error instanceof AppError && error.code === 'CONFLICT') return { status: 'stale', check: null }
            throw error
          }
        } else {
          check = store.qc.insert({ ...base, verdict: decision.kind === 'pass' ? 'pass' : 'needs-attention', score: data.score, issues: data.issues, fixChangeSetId: null })
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.deps.logger.warn('Campaign QC failed', { documentId: input.documentId, revision: input.revision, message })
        check = store.qc.insert({ ...base, verdict: 'error', score: null, issues: [{ layer: '', problem: 'other', detail: message.slice(0, 300), severity: 'blocking' }], fixChangeSetId: null })
      }
      appendFinalStatus(check)
      this.deps.logger.info('Campaign QC recorded', { documentId: input.documentId, revision: input.revision, round, verdict: check.verdict, score: check.score, model: base.model })
      this.changed(projectId, 'qc')
      return { status: 'recorded', check }
    } finally {
      this.qcInFlight.delete(key)
    }
  }

  private async editTurn(projectId: string, request: string, selection: string[], images: Array<{ path: string; label: string }> = []): Promise<{ redesign?: { conceptId: string; direction: string; only?: 'still' | 'motion' | null } } | void> {
    const designTargets = this.designTargets(projectId, selection)
    if (designTargets) return this.designEditTurn(projectId, request, images, designTargets)
    const { store, campaign } = this.context(projectId)
    const deliverables = store.listDeliverableViews(campaign.id)
    const roles = new Set<string>()
    for (const d of deliverables.slice(0, 6)) {
      for (const l of store.getDocument(d.documentId).doc.layers) roles.add(l.role)
    }
    const recent = transcriptText(store.listMessages(campaign.id).slice(-8, -1))
    const supplied = this.mentionables(projectId)
    const placeable = this.context(projectId).assets.list(campaign.id)
      .filter((a) => ['logo', 'product', 'background', 'reference', 'footage', 'character', 'ornament'].includes(a.role))
    const mediaOf = new Map(supplied.map((a) => [a.assetId, a]))
    const userPrompt = editUserPrompt({
      request, selection, deliverables, layerRoles: [...roles], recent,
      assets: placeable.map((a) => `${a.name} — ${a.role} — ${mediaOf.has(a.assetId) ? describeAssetMedia(mediaOf.get(a.assetId)!) : 'media'} — ${a.source}`),
      fonts: [...new Set(this.brandFonts(projectId).map((f) => f.family))],
      artDirection: campaign.brief.artDirection,
      mentions: this.mentionLines(projectId, request)
    })
    const intent = images.length
      ? await this.visionJson(
          editSystemPrompt(),
          `${userPrompt}\n\nUse the attached images (user screenshots and app renders of what they are looking at — videos as frame strips over time) to understand exactly what they mean, e.g. hard-to-read text or a broken graphic. If a render shows a visual defect the user describes, name it concretely in "reply".`,
          images,
          editIntentSchema
        )
      : await this.deps.llm.submitJsonWithRetry(
          this.model,
          editSystemPrompt(),
          userPrompt,
          zodParser(editIntentSchema),
          { temperature: 0, maxTokens: 2000, timeoutMs: 3 * 60_000 }
        )
    const data = intent.data
    if (data.kind === 'chat' || data.kind === 'question') {
      store.appendMessage(campaign.id, { role: 'assistant', text: data.reply, meta: { kind: data.kind === 'question' ? 'question' : 'interview' } })
      return
    }
    const scope = this.bindSelection(data.scope, selection, store.listDeliverables(campaign.id))
    const resolution = resolveScope(scope, store.listDeliverables(campaign.id))
    if (resolution.status === 'ambiguous') {
      store.appendMessage(campaign.id, {
        role: 'assistant',
        text: resolution.question,
        meta: { kind: 'question', ambiguousCandidates: resolution.candidates.map((c) => c.id) }
      })
      return
    }
    if (resolution.status === 'empty') {
      store.appendMessage(campaign.id, { role: 'assistant', text: resolution.message, meta: { kind: 'question' } })
      return
    }
    if (data.kind === 'regenerate') {
      const jobs = await this.pipeline.regenerate(projectId, data.role, data.prompt, resolution.ids, { style: data.style, voice: data.voice, script: data.script })
      store.appendMessage(campaign.id, {
        role: 'assistant',
        text: `${data.reply} (${jobs} generation job${jobs === 1 ? '' : 's'} started. Regenerating now — the master updates automatically when the new version is ready.)`,
        meta: { kind: 'status', scopeLabel: resolution.label, targetIds: resolution.ids }
      })
      return
    }
    const missing: string[] = []
    const ops: Array<z.infer<typeof compositionOpSchema>> = []
    for (const op of data.ops) {
      if (op.op === 'setFont' || op.op === 'setCaptionFont') {
        const requested = op.family.trim().replace(/^#/, '')
        const available = this.brandFonts(projectId)
        const font = available.find((f) => f.family.toLowerCase() === requested.toLowerCase() || f.family.toLowerCase().replace(/[^a-z0-9]/g, '') === requested.toLowerCase().replace(/[^a-z0-9]/g, ''))
        if (!font) {
          store.appendMessage(campaign.id, { role: 'assistant', text: `I couldn't find the font "${op.family}" in this brand. Available fonts: ${[...new Set(available.map((f) => f.family))].join(', ') || '(none)'}.`, meta: { kind: 'question' } })
          return
        }
        ops.push(compositionOpSchema.parse({ ...op, family: font.family, postscriptName: font.weightPs(400), fontWeight: 400 }))
        continue
      }
      if (op.op === 'addOverlay' && placeable.some((asset) => asset.assetId === op.media.assetId && asset.role === 'logo')) {
        ops.push(compositionOpSchema.parse({ op: 'replaceMedia', match: { roles: ['logo'] }, media: op.media }))
        ops.push(compositionOpSchema.parse({ op: 'setVisible', match: { roles: ['logo'] }, visible: true }))
        continue
      }
      if (op.op !== 'useAsset' && op.op !== 'placeCharacter') {
        ops.push(compositionOpSchema.parse(op))
        continue
      }
      const ref = op.asset.trim().replace(/^#/, '')
      const wanted = ref.toLowerCase().replace(/\.[a-z0-9]+$/, '')
      const asset = placeable.find((a) => a.assetId === ref) ??
        findMentioned(ref, placeable) ??
        placeable.find((a) => a.name.toLowerCase() === wanted) ??
        placeable.find((a) => a.name.toLowerCase().includes(wanted))
      if (asset && op.op === 'placeCharacter') {
        const media = this.pipeline.mediaRefFor(projectId, asset.assetId)
        if (asset.role === 'logo') {
          ops.push(compositionOpSchema.parse({ op: 'replaceMedia', match: { roles: ['logo'] }, media }))
          ops.push(compositionOpSchema.parse({ op: 'setVisible', match: { roles: ['logo'] }, visible: true }))
        } else ops.push(compositionOpSchema.parse({ op: 'addOverlay', media, position: op.position, motion: op.motion, name: asset.name }))
        continue
      }
      if (!asset) {
        missing.push(op.asset)
        continue
      }
      if (op.op === 'placeCharacter') continue
      const media = this.pipeline.mediaRefFor(projectId, asset.assetId)
      // "Use Poppers as the character" on documents without a character layer yet → place one.
      const targetsHaveCharacter = store.listDeliverables(campaign.id).filter((d) => resolution.ids.includes(d.id))
        .some((d) => store.getDocument(d.documentId).doc.layers.some((l) => l.role === 'character'))
      if (op.match.roles?.includes('character') && !targetsHaveCharacter) {
        ops.push(compositionOpSchema.parse({ op: 'addOverlay', media, position: 'bottom-left', motion: 'pop', name: asset.name }))
        continue
      }
      ops.push(compositionOpSchema.parse({ op: 'replaceMedia', match: op.match, media }))
      // A swapped logo stays visible even if an earlier edit hid it.
      ops.push(compositionOpSchema.parse({ op: 'setVisible', match: op.match, visible: true }))
    }
    if (ops.length === 0) {
      store.appendMessage(campaign.id, { role: 'assistant', text: `I couldn't find ${missing.join(', ')} among this campaign's assets. Drop it on the Brief pane (or paste its path here) and ask again.`, meta: { kind: 'question' } })
      return
    }
    const cs = store.applyChangeSet({
      id: randomUUID(),
      campaignId: campaign.id,
      request,
      scope,
      targetIds: resolution.ids,
      ops,
      origin: 'chat',
      userText: verbatimUserText(request)
    })
    const changedCount = Object.keys(cs.after).length
    const text =
      changedCount === 0
        ? `Nothing changed. ${cs.skipped.slice(0, 3).join('; ')}`
        : `${data.reply} Changed ${changedCount} of ${resolution.ids.length} (${resolution.label}).${cs.skipped.length ? ` Skipped: ${[...new Set(cs.skipped)].slice(0, 4).join('; ')}.` : ''}`
    store.appendMessage(campaign.id, {
      role: 'assistant',
      text,
      meta: { kind: 'edit', changeSetId: cs.id, scopeLabel: resolution.label, targetIds: resolution.ids }
    })
    if (data.alsoRegenerate) {
      const jobs = await this.pipeline.regenerate(projectId, data.alsoRegenerate.role, data.alsoRegenerate.prompt, resolution.ids)
      store.appendMessage(campaign.id, {
        role: 'assistant',
        text: `Also generating new ${data.alsoRegenerate.role === 'background' ? 'backgrounds (edited from the current ones, same style)' : data.alsoRegenerate.role} — ${jobs} job${jobs === 1 ? '' : 's'} started. The current version stays until each new one lands; undo restores it.`,
        meta: { kind: 'status', scopeLabel: resolution.label, targetIds: resolution.ids }
      })
    }
    this.changed(projectId, 'edit')
  }

  // -------------------------------------------------------------------------
  // Chat corrections on HyperFrames design documents (Stage C1)

  /**
   * Design documents a chat correction targets: the selected design tiles, or
   * (nothing selected) every design master. null = legacy documents → the
   * composition-op edit path.
   */
  private designTargets(projectId: string, selection: string[]): { deliverables: Deliverable[]; selected: boolean } | null {
    const { store, campaign } = this.context(projectId)
    const all = store.listDeliverables(campaign.id)
    const isDesign = (d: Deliverable) => {
      try {
        return !!store.getDocument(d.documentId).doc.design
      } catch {
        return false
      }
    }
    if (selection.length) {
      const picked = all.filter((d) => selection.includes(d.id))
      const designs = picked.filter(isDesign)
      if (designs.length) return { deliverables: designs, selected: true }
      if (picked.length) return null
    }
    const masters = all.filter((d) => d.isMaster && isDesign(d))
    return masters.length ? { deliverables: masters, selected: false } : null
  }

  /**
   * "No text on screen until the CTA / except the end card": persisted in the
   * brief (art direction line + captions off) so every redesign honours it.
   */
  private persistEndCardTextOnly(projectId: string, request: string): void {
    const { store, campaign } = this.context(projectId)
    const askedNow = wantsEndCardTextOnly(request)
    // Also already in the art direction, or said in an earlier chat turn (before this direction was persisted).
    const active =
      askedNow ||
      wantsEndCardTextOnly(campaign.brief.artDirection) ||
      store.listMessages(campaign.id).some((m) => m.role === 'user' && wantsEndCardTextOnly(m.text))
    if (!active) return
    const brief = campaign.brief
    const persisted = brief.artDirection.includes(END_CARD_TEXT_ONLY_DIRECTION) && brief.sound.captions === false
    if (!persisted) {
      const artDirection = brief.artDirection.includes(END_CARD_TEXT_ONLY_DIRECTION) ? brief.artDirection : [brief.artDirection.trim(), END_CARD_TEXT_ONLY_DIRECTION].filter(Boolean).join('\n')
      store.updateBrief(campaign.id, campaignBriefSchema.parse({ ...brief, artDirection, sound: { ...brief.sound, captions: false } }), campaign.revision)
      this.changed(projectId, 'brief')
    }
    // Asked now (or first persisted): hide every pre-end-card text layer on the
    // unapproved motion masters at once — one undoable change set. Later turns
    // never re-hide text the client deliberately brings back.
    if (!askedNow && persisted) return
    const approved = new Set(store.listDeliverableViews(campaign.id).filter((v) => v.approvedRevision !== null).map((v) => v.id))
    const ops: Array<{ op: 'design'; ops: DesignOpInput[]; lenient: true; documentIds: string[] }> = []
    const touched: Deliverable[] = []
    let hidden = 0
    for (const d of store.listDeliverables(campaign.id).filter((x) => x.isMaster && x.kind === 'video' && !approved.has(x.id))) {
      const design = store.getDocument(d.documentId).doc.design
      if (!design) continue
      const visible = new Set(design.layers.filter((l) => l.visible).map((l) => l.id))
      const ids = stripPreEndCardText(design).removed.filter((id) => visible.has(id))
      if (!ids.length) continue
      ops.push({ op: 'design', ops: ids.map((layerId) => ({ op: 'setVisible', layerId, visible: false })), lenient: true, documentIds: [d.documentId] })
      touched.push(d)
      hidden += ids.length
    }
    if (!ops.length) return
    const cs = store.applyChangeSet(
      {
        id: randomUUID(),
        campaignId: campaign.id,
        request,
        scope: { kind: 'selection', deliverableIds: touched.map((d) => d.id) },
        targetIds: touched.map((d) => d.id),
        ops: ops.map((o) => compositionOpSchema.parse(o)),
        origin: 'chat',
        userText: verbatimUserText(request)
      },
      { respectPins: false }
    )
    store.appendMessage(campaign.id, {
      role: 'assistant',
      text: `No text before the end card on ${touched.map((d) => d.label).join(' and ')}: hid ${hidden} text layer${hidden === 1 ? '' : 's'} (captions included); the end card keeps the logo and the CTA. Saved in the brief (captions off), so redesigns keep it.`,
      meta: { kind: 'edit', changeSetId: cs.id, scopeLabel: cs.scopeLabel, targetIds: touched.map((d) => d.id) }
    })
    this.changed(projectId, 'edit')
  }

  private async designEditTurn(
    projectId: string,
    request: string,
    images: Array<{ path: string; label: string }>,
    target: { deliverables: Deliverable[]; selected: boolean }
  ): Promise<{ redesign?: { conceptId: string; direction: string; only?: 'still' | 'motion' | null } } | void> {
    this.persistEndCardTextOnly(projectId, request)
    const { store, campaign, assets } = this.context(projectId)
    const approvedIds = new Set(store.listDeliverableViews(campaign.id).filter((v) => v.approvedRevision !== null).map((v) => v.id))
    const docs = target.deliverables.map((d) => {
      const head = store.getDocument(d.documentId)
      return { id: d.documentId, label: d.label, kind: d.kind, design: head.doc.design!, deliverable: d, approved: approvedIds.has(d.id) } satisfies DesignChatDoc & { deliverable: Deliverable }
    })
    const assetLines = assets
      .list(campaign.id)
      .filter((a) => a.source !== 'generated' && ['logo', 'product', 'character', 'background', 'reference', 'ornament', 'footage'].includes(a.role))
      .flatMap((a) => {
        try {
          const ref = this.pipeline.mediaRefFor(projectId, a.assetId)
          const kind = this.pipeline.assetForRevision(projectId, ref.revisionId)?.kind
          return [`${a.name} — ${a.role}${kind === 'video' ? ' (kind video)' : ''} — ${ref.revisionId} — ${ref.width}×${ref.height}`]
        } catch {
          return []
        }
      })
    const concept = headsOf(store.listConcepts(campaign.id)).find((c) => c.status === 'selected')
    const userPrompt = designEditUserPrompt({
      request,
      docs,
      selectionNote: target.selected
        ? `the user's selected tile(s): ${docs.map((d) => d.label).join(', ')}`
        : `nothing selected — the campaign's master designs (${docs.map((d) => d.label).join(', ')})`,
      assets: assetLines,
      ...(concept?.palette ? { palette: Object.entries(concept.palette).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') } : {}),
      artDirection: campaign.brief.artDirection,
      mentions: this.mentionLines(projectId, request),
      recent: transcriptText(store.listMessages(campaign.id).slice(-8, -1))
    })
    const started = Date.now()
    let data: DesignChatIntent | null = null
    let feedback = ''
    for (let attempt = 0; attempt < 2 && !data; attempt += 1) {
      const prompt = `${userPrompt}${feedback}`
      const intent = images.length
        ? await this.visionJson(designEditSystemPrompt(), `${prompt}\n\nThe attached images are the user's screenshots and the app's renders of what they are looking at — use them to understand exactly what they mean.`, images, designChatIntentSchema)
        : await this.deps.llm.submitJsonWithRetry(this.model, designEditSystemPrompt(), prompt, zodParser(designChatIntentSchema), { temperature: 0, maxTokens: 4000, timeoutMs: 3 * 60_000 })
      const candidate = intent.data
      if (candidate.kind === 'edit' && candidate.ops.length) {
        // Dry run on every targeted document before anything is written.
        const errors: string[] = []
        for (const doc of docsForApply(docs, candidate.apply)) {
          try {
            applyOps(store.getDocument(doc.id).doc, [compositionOpSchema.parse({ op: 'design', ops: candidate.ops, lenient: true })], { respectPins: false })
          } catch (error) {
            errors.push(`${doc.label}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (errors.length) {
          feedback = `\n\nYour previous answer could not be applied: ${errors.join(' | ').slice(0, 1500)}\nPrevious answer: ${JSON.stringify(candidate).slice(0, 3000)}\nFix the ops (valid layer ids, declared fonts, allowed style values) and answer again.`
          continue
        }
      }
      data = candidate
    }
    this.deps.logger.info('Campaign design chat turn', { ms: Date.now() - started, kind: data?.kind ?? 'failed' })
    if (!data) {
      store.appendMessage(campaign.id, { role: 'assistant', text: 'I could not turn that into a valid change. Nothing was changed — try saying it another way (e.g. “move the headline to the top”).', meta: { kind: 'error' } })
      return
    }
    if (data.kind === 'chat' || data.kind === 'question') {
      store.appendMessage(campaign.id, { role: 'assistant', text: data.reply, meta: { kind: data.kind === 'question' ? 'question' : 'interview' } })
      return
    }
    if (data.kind === 'redesign') {
      const masterConcept = concept ?? headsOf(store.listConcepts(campaign.id)).find((c) => c.status !== 'rejected')
      if (!masterConcept) {
        store.appendMessage(campaign.id, { role: 'assistant', text: 'There is no selected concept to redesign from. Pick a concept first.', meta: { kind: 'error' } })
        return
      }
      // A redesign only replaces the masters the request targets; approved
      // masters and the "based on" master are never replaced unless named.
      const masterDocs = docs.filter((d) => d.deliverable.isMaster)
      const { targets: replace, leftAlone } = protectApproved(masterDocs.length ? masterDocs : docs, { apply: data.apply, includeApproved: data.includeApproved, basis: data.basis, selected: false })
      const kept = leftAlone.map((d) => `${d.label}${d.approved ? ' (approved)' : ''}`)
      if (!replace.length) {
        store.appendMessage(campaign.id, { role: 'assistant', text: `Nothing was redesigned: ${kept.join(' and ')} ${kept.length === 1 ? 'is' : 'are'} kept as ${kept.length === 1 ? 'it is' : 'they are'}. Name the master explicitly (e.g. “redesign the approved still too”) if you want it replaced.`, meta: { kind: 'status' } })
        return
      }
      const only = replace.length === 1 && masterDocs.length > 1 ? (replace[0]!.kind === 'static' ? 'still' : 'motion') : null
      const basisDoc = data.basis ? docs.find((d) => d.kind === (data.basis === 'still' ? 'static' : 'video')) : undefined
      const direction = basisDoc
        ? `${data.direction}\n\nBASIS — build this design from the client's current ${basisDoc.kind === 'static' ? 'still' : 'motion'} master (they cleaned it up by hand): keep its layout, exact copy, type styling, colours and element positions, translated to this format, then add the motion. Current design of that master:\n${summarizeDesignDoc(basisDoc).slice(0, 6000)}`
        : data.direction
      store.appendMessage(campaign.id, {
        role: 'assistant',
        text: `${data.reply} Designing a new ${only === 'motion' ? 'motion master' : only === 'still' ? 'still master' : 'master'} now (2–3 min) — it replaces ${replace.map((d) => d.label).join(' and ')} automatically; the current version stays in the history.${kept.length ? ` Left alone: ${kept.join(', ')}.` : ''}`,
        meta: { kind: 'status' }
      })
      this.changed(projectId, 'message')
      return { redesign: { conceptId: masterConcept.id, direction, only } }
    }
    const scoped = protectApproved(docs, { apply: data.apply, includeApproved: data.includeApproved, selected: target.selected })
    const targets = scoped.targets
    const leftAloneNote = scoped.leftAlone.length ? ` Left ${scoped.leftAlone.map((d) => d.label).join(' and ')} alone (approved — name it to change it).` : ''
    if (!targets.length) {
      store.appendMessage(campaign.id, { role: 'assistant', text: `Nothing changed: ${scoped.leftAlone.map((d) => d.label).join(' and ')} ${scoped.leftAlone.length === 1 ? 'is' : 'are'} approved, so I left ${scoped.leftAlone.length === 1 ? 'it' : 'them'} alone. Name the master (e.g. “on the approved still too”) or select it to change it.`, meta: { kind: 'status' } })
      return
    }
    const ids = targets.map((d) => d.deliverable.id)
    let editMessage = false
    if (data.ops.length) {
      // Video assets on the character (a supplied talking clip) become a
      // transparent video layer on the motion master only; stills keep images.
      const videoDoc = targets.find((d) => d.kind === 'video')
      const prepared = videoDoc ? await this.prepareDesignOps(projectId, videoDoc.id, data.ops) : { ops: data.ops, note: '', videoPlaced: false }
      const isVideoPlacement = (op: DesignOpInput) =>
        (op.op === 'replaceSrc' && this.pipeline.assetForRevision(projectId, op.revisionId)?.kind === 'video') ||
        (op.op === 'addLayer' && !!op.layer.src?.revisionId && op.layer.role !== 'plate' && op.layer.role !== 'footage' && this.pipeline.assetForRevision(projectId, op.layer.src.revisionId)?.kind === 'video')
      const designOps = prepared.videoPlaced
        ? [
            { op: 'design', ops: prepared.ops, lenient: true, documentIds: targets.filter((d) => d.kind === 'video').map((d) => d.id) },
            ...(targets.some((d) => d.kind !== 'video') && data.ops.some((op) => !isVideoPlacement(op))
              ? [{ op: 'design', ops: data.ops.filter((op) => !isVideoPlacement(op)), lenient: true, documentIds: targets.filter((d) => d.kind !== 'video').map((d) => d.id) }]
              : [])
          ]
        : [{ op: 'design', ops: data.ops, lenient: true }]
      const cs = store.applyChangeSet(
        {
          id: randomUUID(),
          campaignId: campaign.id,
          request,
          scope: { kind: 'selection', deliverableIds: ids },
          targetIds: ids,
          ops: designOps.map((o) => compositionOpSchema.parse(o)),
          origin: 'chat',
          userText: verbatimUserText(request)
        },
        { respectPins: false }
      )
      const changed = targets.filter((d) => cs.after[d.id] !== undefined)
      store.appendMessage(campaign.id, {
        role: 'assistant',
        text: changed.length
          ? `${data.reply}${prepared.note ? ` ${prepared.note}` : ''}${changed.length < targets.length ? ` (${targets.filter((d) => !changed.includes(d)).map((d) => d.label).join(', ')} had nothing to change.)` : ''}${leftAloneNote}`
          : `Nothing changed${cs.skipped.length ? ` — ${[...new Set(cs.skipped)].slice(0, 3).join('; ')}` : ''}.`,
        meta: { kind: 'edit', changeSetId: cs.id, scopeLabel: cs.scopeLabel, targetIds: ids }
      })
      editMessage = true
    }
    const noun: Record<'background' | 'footage' | 'vo' | 'music' | 'sfx' | 'character', string> = {
      background: 'background', footage: 'footage', vo: 'voiceover', music: 'music', sfx: 'sound effect', character: 'talking character'
    }
    // One request = one job batch per media role: several "footage" entries
    // (e.g. one per still) are a single animate request, so one status line.
    const media: typeof data.media = []
    for (const m of data.media) {
      const same = m.role === 'footage' ? media.find((x) => x.role === 'footage') : undefined
      if (same) same.prompt = `${same.prompt} / ${m.prompt}`.slice(0, 2000)
      else media.push({ ...m })
    }
    for (const [i, m] of media.entries()) {
      const videoIds = targets.filter((d) => d.kind === 'video').map((d) => d.deliverable.id)
      const mediaIds = m.role === 'background' ? ids : videoIds.length ? videoIds : docs.filter((d) => d.kind === 'video').map((d) => d.deliverable.id)
      if (!mediaIds.length) {
        store.appendMessage(campaign.id, { role: 'assistant', text: `There is no video master to put new ${noun[m.role]} on.`, meta: { kind: 'question' } })
        continue
      }
      let jobs = 0
      try {
        jobs = await this.pipeline.regenerate(projectId, m.role, m.prompt, mediaIds, {
          ...(m.style ? { style: m.style } : {}),
          ...(m.voice ? { voice: m.voice } : {}),
          ...(m.script ? { script: m.script } : {}),
          fresh: m.role === 'background' ? m.edit !== true : false
        })
      } catch (error) {
        store.appendMessage(campaign.id, { role: 'assistant', text: `Could not start the new ${noun[m.role]}: ${error instanceof Error ? error.message : String(error)}`, meta: { kind: 'error' } })
        continue
      }
      const lead = !editMessage && i === 0 ? `${data.reply} ` : ''
      store.appendMessage(campaign.id, {
        role: 'assistant',
        text: jobs
          ? lead
            ? `${lead}(${jobs} generation job${jobs === 1 ? '' : 's'} started; the current version stays until the new one lands.)`
            : `Regenerating the ${noun[m.role]} (${jobs} job${jobs === 1 ? '' : 's'}) — the master updates by itself when it's ready; the current version stays until then.`
          : `No ${noun[m.role]} job could be started${this.pipeline.noJobReasonFor(projectId) ? `: ${this.pipeline.noJobReasonFor(projectId)}` : ''}. Nothing else was changed.`,
        meta: { kind: 'status', scopeLabel: target.selected ? 'selection' : 'masters', targetIds: mediaIds }
      })
    }
    this.changed(projectId, 'edit')
  }

  /**
   * "only this one" with tiles selected binds to the selection — but only to
   * selected tiles that also satisfy every stated constraint (a static-only
   * request never edits a selected video). An empty intersection keeps the
   * filter so the resolver reports / asks instead of guessing.
   */
  private bindSelection(scope: TargetScope, selection: string[], all: Deliverable[]): TargetScope {
    if (scope.kind === 'selection' && scope.deliverableIds.length === 0 && selection.length) {
      return { kind: 'selection', deliverableIds: selection }
    }
    if (scope.kind === 'filter' && scope.expect === 'one' && selection.length > 0 && !scope.platforms?.length && !scope.placements?.length) {
      const allowed = new Set(filterDeliverables(scope, all).map((d) => d.id))
      const hit = selection.filter((id) => allowed.has(id))
      if (hit.length === 1) return { kind: 'selection', deliverableIds: hit }
    }
    return scope
  }

  undo(projectId: string, changeSetId?: string): CampaignState {
    const { store, campaign } = this.context(projectId)
    const sets = store.listChangeSets(campaign.id)
    const target = changeSetId
      ? sets.find((c) => c.id === changeSetId)
      : [...sets].reverse().find((c) => c.status === 'applied' && c.undoOf === null && Object.keys(c.after).length > 0)
    if (!target) {
      store.appendMessage(campaign.id, { role: 'assistant', text: 'There is nothing to undo.', meta: { kind: 'status' } })
    } else {
      try {
        // A regeneration request lands as one change set per job (each size's
        // plate + chained H3 re-animation) under ONE chat note: undo them all,
        // newest first.
        const group = this.regenGroup(store, campaign.id, target.id).filter((c) => c.id !== target.id && c.status === 'applied')
        for (const c of [...group].reverse()) store.undoChangeSet(c.id, randomUUID())
        const undo = store.undoChangeSet(target.id, randomUUID())
        store.appendMessage(campaign.id, {
          role: 'assistant',
          // Undoing an undo is a redo (the design editor's ⇧⌘Z).
          text: target.undoOf !== null
            ? `Redid “${target.request.replace(/^(Undo: )+/, '')}” on ${Object.keys(undo.after).length} deliverable(s).`
            : `Undid “${target.request}” on ${Object.keys(undo.after).length} deliverable(s).`,
          meta: { kind: 'edit', scopeLabel: target.scopeLabel, targetIds: target.targetIds }
        })
      } catch (error) {
        store.appendMessage(campaign.id, { role: 'assistant', text: `Could not undo: ${error instanceof Error ? error.message : String(error)}`, meta: { kind: 'error' } })
      }
    }
    this.changed(projectId, 'edit')
    return this.state(projectId)
  }

  /** Every change set of the regeneration request a `regen-<jobId>` change set belongs to (chronological). */
  private regenGroup(store: CampaignStore, campaignId: string, changeSetId: string): ChangeSet[] {
    if (!changeSetId.startsWith('regen-')) return []
    const runOf = (jobId: string): string | null => {
      const t = store.listJobLinks(campaignId).find((l) => l.jobId === jobId)?.target as { run?: unknown } | undefined
      return typeof t?.run === 'string' ? t.run : null
    }
    const run = runOf(changeSetId.slice('regen-'.length))
    if (!run) return []
    return store.listChangeSets(campaignId).filter((c) => c.id.startsWith('regen-') && c.undoOf === null && runOf(c.id.slice('regen-'.length)) === run)
  }

  async cancelJob(projectId: string, jobId: string): Promise<CampaignState> {
    await this.deps.generation.cancel(jobId)
    this.changed(projectId, 'jobs')
    return this.state(projectId)
  }

  retryJob(projectId: string, jobId: string): CampaignState {
    const { store, campaign } = this.context(projectId)
    const link = store.listJobLinks(campaign.id).find((l) => l.jobId === jobId)
    const job = this.deps.generation.retry(jobId)
    if (link) store.linkJob({ jobId: job.id, campaignId: campaign.id, purpose: link.purpose, target: link.target })
    this.changed(projectId, 'jobs')
    return this.state(projectId)
  }

  deliverableViews(projectId: string): DeliverableView[] {
    const { store, campaign } = this.context(projectId)
    return store.listDeliverableViews(campaign.id)
  }

  get promptVersion(): string {
    return CAMPAIGN_PROMPT_VERSION
  }

  ratioOf(width: number, height: number): RatioClass {
    return ratioClassOf(width, height)
  }

  fileExists(path: string): boolean {
    return existsSync(path)
  }
}

function describeProvenance(row: CampaignAssetRow, provenance: Record<string, unknown> | undefined): string {
  if (row.source === 'library') return `Brand library ${row.libraryRevisionId ? `revision ${row.libraryRevisionId.slice(0, 8)}` : ''}`
  if (row.source === 'import') return 'Imported by you'
  const endpoint = typeof provenance?.['endpointId'] === 'string' ? provenance['endpointId'] : null
  const request = typeof provenance?.['falRequestId'] === 'string' ? provenance['falRequestId'] : null
  return `Generated${endpoint ? ` with ${endpoint}` : ''}${request ? ` · request ${request}` : ''}${row.jobId ? ` · job ${row.jobId.slice(0, 8)}` : ''}`
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** QC evidence renders, content-addressed under <project>/qc/. */
async function saveQcImage(projectPath: string, image: { mime: string; bytes: Uint8Array }): Promise<string> {
  const b = image.bytes
  if (image.mime !== 'image/png' || b[0] !== 0x89 || b[1] !== 0x50) throw new AppError('INVALID_INPUT', 'QC renders must be PNG')
  const file = `${createHash('sha256').update(b).digest('hex').slice(0, 16)}.png`
  await mkdir(join(projectPath, 'qc'), { recursive: true })
  await writeFile(join(projectPath, 'qc', file), b)
  return file
}

async function saveChatImage(projectPath: string, image: { mime: string; bytes: Uint8Array }): Promise<string> {
  const ext = image.mime === 'image/jpeg' ? 'jpg' : image.mime === 'image/webp' ? 'webp' : 'png'
  // Content check, not just the declared type.
  const b = image.bytes
  const ok = ext === 'png' ? b[0] === 0x89 && b[1] === 0x50 : ext === 'jpg' ? b[0] === 0xff && b[1] === 0xd8 : b[8] === 0x57 && b[9] === 0x45
  if (!ok) throw new AppError('INVALID_INPUT', 'The attachment is not a valid image')
  const file = `${createHash('sha256').update(b).digest('hex').slice(0, 16)}.${ext}`
  await mkdir(join(projectPath, 'chat-attachments'), { recursive: true })
  await writeFile(join(projectPath, 'chat-attachments', file), b)
  return file
}

/**
 * Art direction accumulates: the extractor may append new instructions but
 * never drops what the user (or an earlier turn) already wrote. When the new
 * text no longer contains the previous text verbatim, the previous text is
 * kept and only genuinely new lines are appended.
 */
export function mergeArtDirection(previous: string, extracted: string): string {
  const prev = previous.trim()
  const next = extracted.trim()
  if (!prev) return next
  if (!next || next === prev) return prev
  const squash = (t: string) => t.toLowerCase().replace(/\s+/g, ' ')
  if (squash(next).includes(squash(prev))) return next
  const added = next
    .split(/\n+|(?<=[.!?])\s+/)
    .map((line) => line.trim())
    .filter((line) => line && !squash(prev).includes(squash(line)))
  return added.length ? `${prev}\n${added.join(' ')}` : prev
}
