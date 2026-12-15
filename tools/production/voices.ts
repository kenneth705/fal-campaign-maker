import type { AppServices } from '../../src/main/services/bootstrap'
import type { FalQueueAdapter } from '../../src/main/generation/adapter'
import { VoiceoverService, extractNarration } from '../../src/main/services/voiceover'
import { cloneToSpeechFor } from '../../src/shared/catalog/voice-cloning'
import { voicePresetsFor } from '../../src/shared/catalog/voice-presets'
import { hashVideoRequest } from './video-requests'
import { parseEditorDocument, type EditorDocument } from '../../src/shared/editor/document'
import { monologueSlotIdsIn } from '../../src/renderer/features/assembly/insertMonologue'
import { narrationPlacementEvidence } from '../../src/shared/editor/narration-placements'

export const PRODUCTION_MONOLOGUE_FAMILY = '988e6500-77ce-5c7c-9fb2-9ae216ade4b0'
export const PRODUCTION_NARRATION_FAMILY = '6259e190-536a-5274-b3df-4c3eb5221e80'

/** Manual unkeyed VO inside an act is also existing narration: leave it alone. */
export function placedProductionSpeech(document: EditorDocument) {
  const monologueSlots = monologueSlotIdsIn(document)
  const narrationActs = narrationPlacementEvidence(document).occupiedActIds
  return { monologueSlots, narrationActs }
}

export interface VoicePlanChoices {
  monologueFamilyId?: string
  monologueFallback?: string
  narrationFamilyId?: string
  narrator?: string
}

/** Uses production request preparation but an adapter that cannot upload/submit.
 * Existing recordings and uncertain/inflight submissions always win over new work.
 * Uncached clone prerequisites are reported; this planner never performs them. */
export async function planMissingVoices(
  projectId: string,
  services: AppServices,
  choices: VoicePlanChoices = {}
) {
  const { db } = services.projectSession.getOpenProjectContext(projectId)
  const preferences = {
    ...services.voiceover.getSpeechPreferences(projectId),
    ...Object.fromEntries(Object.entries(choices).filter(([, value]) => value !== undefined))
  }
  const voiceover = new VoiceoverService({
    session: services.projectSession,
    catalog: services.catalog,
    media: services.media,
    voices: services.voices,
    logger: services.logger,
    adapter: new Proxy({} as FalQueueAdapter, {
      get: () => () => {
        throw new Error(
          'Planning cannot call the provider; voice cloning needs a separately reviewed prerequisite'
        )
      }
    })
  })
  const families = services.catalog.listFamilies().filter((family) => family.enabled)
  const speechOptions = families.flatMap((family) => {
    const endpoint = family.endpoints.find(
      (e) => e.capability === 'text-to-speech' && e.status === 'active'
    )
    if (!endpoint) return []
    try {
      const controls = services.catalog.getEndpointMapping(endpoint.endpointId).controls
      if (!controls.some((c) => c.control === 'text' || c.control === 'prompt')) return []
      const library =
        controls.some((c) => c.control === 'voiceSample') || !!cloneToSpeechFor(endpoint.endpointId)
      const presetControl = controls.find((c) => c.control === 'voicePreset')
      const presets = presetControl
        ? (presetControl.enumValues ?? [...voicePresetsFor(endpoint.endpointId)])
        : []
      return library || presets.length
        ? [
            {
              familyId: family.id,
              name: family.displayName,
              endpointId: endpoint.endpointId,
              library,
              presets
            }
          ]
        : []
    } catch {
      return []
    }
  })
  const jobs = db
    .prepare(
      `SELECT id,state,result_asset_id,endpoint_id,provenance_json FROM generation_jobs
    WHERE media_kind='audio' AND (state='succeeded' OR state NOT IN ('failed','cancelled')
      OR error_message LIKE 'Submission outcome unknown%') ORDER BY created_at DESC,rowid DESC`
    )
    .all<{
      id: string
      state: string
      result_asset_id: string | null
      endpoint_id: string
      provenance_json: string
    }>()
  const film = services.projectSession
    .listEditorDocuments(projectId)
    .find((document) => document.scopeType === 'film')
  const placements = film
    ? placedProductionSpeech(
        parseEditorDocument(services.projectSession.getEditorDocumentById(projectId, film.id).body)
      )
    : null
  const recordedSlots = placements?.monologueSlots ?? new Set<string>(),
    narratedActs = placements?.narrationActs ?? new Set<string>()
  const preservedJobs: Array<{ jobId: string; state: string; slotId?: string; actId?: string }> = []
  for (const job of jobs) {
    const settings = (
      JSON.parse(job.provenance_json) as { normalizedSettings?: Record<string, unknown> }
    ).normalizedSettings
    const slotId = settings?.monologueSlotId,
      actId = settings?.voiceoverActId
    if (typeof slotId === 'string') {
      recordedSlots.add(slotId)
      preservedJobs.push({ jobId: job.id, state: job.state, slotId })
    }
    if (typeof actId === 'string') {
      narratedActs.add(actId)
      preservedJobs.push({ jobId: job.id, state: job.state, actId })
    }
  }
  const monologues = db
    .prepare(
      `SELECT c.id,c.applied_slot_id AS slotId FROM storyboard_clips c
    JOIN storyboard_scenes s ON s.id=c.scene_id JOIN storyboard_acts a ON a.id=s.act_id
    JOIN storyboard_drafts d ON d.id=a.draft_id WHERE d.status='applied'
    AND trim(COALESCE(c.monologue,''))<>'' ORDER BY a.order_key,s.order_key,c.order_key,c.id`
    )
    .all<{ id: string; slotId: string | null }>()
  const missing = monologues.filter((clip) => !clip.slotId || !recordedSlots.has(clip.slotId))
  const monologueFamilyId = preferences.monologueFamilyId ?? speechOptions[0]?.familyId
  const fallback = preferences.monologueFallback
  const prepared =
    missing.length && monologueFamilyId
      ? await voiceover.prepareMonologueJobs({
          projectId,
          clipIds: missing.map((clip) => clip.id),
          familyId: monologueFamilyId,
          ...(fallback?.startsWith('voice:') ? { fallbackVoiceId: fallback.slice(6) } : {}),
          ...(fallback?.startsWith('preset:') ? { fallbackPresetVoice: fallback.slice(7) } : {})
        })
      : {
          requests: [],
          resolutions: [],
          skipped: missing.map((clip) => ({ clipId: clip.id, reason: 'No usable speech model' }))
        }
  const narrationFamilyId = preferences.narrationFamilyId ?? speechOptions[0]?.familyId
  const narrator = preferences.narrator
  const narration = []
  for (const act of services.projectSession.getSnapshot(projectId).acts) {
    if (narratedActs.has(act.id)) continue
    const session = voiceover.getNarrationSession(projectId, act.id)
    let request: Awaited<ReturnType<VoiceoverService['prepareJob']>> | null = null
    let reason: string | null = null
    if (!session?.narration.trim())
      reason = 'Narration must be drafted before the exact TTS payload can be reviewed'
    else if (!narrationFamilyId || !narrator)
      reason =
        'No narrator/model selected; preserve choices and supply an explicit production choice'
    else {
      try {
        request = await voiceover.prepareJob({
          projectId,
          actId: act.id,
          text: session.narration,
          familyId: narrationFamilyId,
          ...(narrator.startsWith('voice:') ? { voiceId: narrator.slice(6) } : {}),
          ...(narrator.startsWith('preset:') ? { presetVoice: narrator.slice(7) } : {})
        })
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error)
      }
    }
    narration.push({
      actId: act.id,
      actName: act.name,
      existingText: session?.narration ?? null,
      writerRequest: session?.narration.trim()
        ? null
        : voiceover.previewNarrationDraft(projectId, act.id),
      request,
      requestHash: request ? hashVideoRequest(request) : null,
      reason
    })
  }
  return {
    projectId,
    plannedAt: new Date().toISOString(),
    preferences,
    speechOptions,
    selected: {
      monologueFamilyId,
      narrationFamilyId,
      narrator: narrator ?? null,
      monologueModelSource: preferences.monologueFamilyId
        ? 'persisted or explicit choice'
        : 'same first usable model as UI'
    },
    summary: {
      totalMonologues: monologues.length,
      preservedMonologueSlots: recordedSlots.size,
      missingMonologues: missing.length,
      builtMonologueRequests: prepared.requests.length,
      missingNarrationActs: narration.length,
      preservedNarrationActs: narratedActs.size
    },
    preservedJobs,
    monologues: {
      ...prepared,
      requests: prepared.requests.map((entry) => ({
        ...entry,
        requestHash: hashVideoRequest(entry.request)
      }))
    },
    narration
  }
}

interface VoiceExecutionOptions {
  execute: boolean
  limit: number
}
export interface VoiceExecutionHooks {
  report: (event: Record<string, unknown>) => void
  waitForJobs: (jobIds: string[]) => Promise<void>
  stopping?: () => boolean
}
function validateRun(options: VoiceExecutionOptions) {
  if (!Number.isSafeInteger(options.limit) || options.limit < 1)
    throw new Error('Voice production limit must be a positive integer')
}
function productionChoices(services: AppServices, projectId: string): VoicePlanChoices {
  const saved = services.voiceover.getSpeechPreferences(projectId)
  return {
    monologueFamilyId: saved.monologueFamilyId ?? PRODUCTION_MONOLOGUE_FAMILY,
    monologueFallback: saved.monologueFallback ?? '',
    narrationFamilyId: saved.narrationFamilyId ?? PRODUCTION_NARRATION_FAMILY,
    narrator: saved.narrator ?? 'preset:Rachel'
  }
}
export async function runMissingMonologues(
  services: AppServices,
  projectId: string,
  options: VoiceExecutionOptions & { clipIds?: string[] },
  hooks: VoiceExecutionHooks
) {
  validateRun(options)
  const choices = productionChoices(services, projectId)
  const plan = await planMissingVoices(projectId, services, choices)
  const selected = plan.monologues.requests
    .filter((entry) => !options.clipIds || options.clipIds.includes(entry.clipId))
    .slice(0, options.limit)
  for (const { request } of selected) {
    if (request.endpointId !== 'resemble-ai/chatterboxhd/text-to-speech' || !request.uploads.length)
      throw new Error(
        'Monologue request differs from the reviewed assigned-sample Chatterbox HD contract'
      )
  }
  hooks.report({
    projectId,
    kind: 'monologues',
    execute: options.execute,
    requests: selected,
    skipped: plan.monologues.skipped,
    preservedJobs: plan.preservedJobs
  })
  if (!options.execute || !selected.length)
    return { selected, skipped: plan.monologues.skipped, jobIds: [] }
  if (!services.budget.context(projectId))
    throw new Error('An active shared production budget is required')
  if (hooks.stopping?.()) throw new Error('Stopped before voice admission')
  services.voiceover.setSpeechPreferences(projectId, {
    monologueFamilyId: choices.monologueFamilyId!,
    monologueFallback: choices.monologueFallback || null
  })
  const jobs = services.generation.submitBatch(selected.map((entry) => entry.request))
  const jobIds = jobs.map((job) => job.id)
  hooks.report({ projectId, admittedJobIds: jobIds })
  await hooks.waitForJobs(jobIds)
  return { selected, skipped: plan.monologues.skipped, jobIds }
}

/** Sequential writer → durable session → TTS. A previous writer with no usable
 * text is reported for recovery rather than blindly purchased a second time. */
export async function runMissingNarration(
  services: AppServices,
  projectId: string,
  options: VoiceExecutionOptions & { actIds?: string[] },
  hooks: VoiceExecutionHooks
) {
  validateRun(options)
  const choices = productionChoices(services, projectId)
  const plan = await planMissingVoices(projectId, services, choices)
  const selected = plan.narration
    .filter((entry) => !options.actIds || options.actIds.includes(entry.actId))
    .slice(0, options.limit)
  hooks.report({ projectId, kind: 'narrate', execute: options.execute, selected, choices })
  if (!options.execute || !selected.length) return { selected, completed: [] }
  if (!services.budget.context(projectId))
    throw new Error('An active shared production budget is required')
  if (
    choices.narrationFamilyId !== PRODUCTION_NARRATION_FAMILY ||
    choices.narrator !== 'preset:Rachel'
  )
    throw new Error(
      'Existing narrator preferences differ from the reviewed Rachel/ElevenLabs v3 contract; review before changing them'
    )
  services.voiceover.setSpeechPreferences(projectId, {
    narrationFamilyId: PRODUCTION_NARRATION_FAMILY,
    narrator: 'preset:Rachel'
  })
  const completed: Array<{ actId: string; jobId: string }> = []
  for (const act of selected) {
    if (hooks.stopping?.()) throw new Error('Stopped before the next narration act')
    // Recheck after each await: another admitted/placed recording must win.
    const current = await planMissingVoices(projectId, services, choices)
    if (!current.narration.some((entry) => entry.actId === act.actId)) continue
    let text = services.voiceover.getNarrationSession(projectId, act.actId)?.narration.trim() ?? ''
    if (!text) {
      const previous = services.operations
        .list(projectId)
        .filter(
          (operation) => operation.kind === 'voiceover-draft' && operation.targetId === act.actId
        )
      const recovered = previous.find(
        (operation) =>
          typeof operation.result.narration === 'string' && operation.result.narration.trim()
      )
      const raw = recovered?.result.rawOutput
      if (recovered) {
        text = String(recovered.result.narration).trim()
        services.voiceover.saveNarrationSession(
          projectId,
          act.actId,
          typeof raw === 'string' ? [{ role: 'assistant', content: raw }] : [],
          text
        )
      } else {
        const rawRecovered = previous.find(
          (operation) =>
            typeof operation.result.rawOutput === 'string' &&
            extractNarration(operation.result.rawOutput)
        )
        if (rawRecovered) {
          const reply = String(rawRecovered.result.rawOutput)
          text = extractNarration(reply)!
          services.voiceover.saveNarrationSession(
            projectId,
            act.actId,
            [{ role: 'assistant', content: reply }],
            text
          )
        } else if (previous.length) {
          throw new Error(
            `Narration writer for ${act.actName} has existing ambiguous or unusable results; inspect operations before retrying`
          )
        } else {
          hooks.report({
            projectId,
            actId: act.actId,
            writerRequest: services.voiceover.previewNarrationDraft(projectId, act.actId)
          })
          text = (await services.voiceover.draftNarration(projectId, act.actId)).narration.trim()
        }
      }
    }
    if (hooks.stopping?.()) throw new Error('Stopped after saving narration text, before TTS')
    const request = await services.voiceover.prepareJob({
      projectId,
      actId: act.actId,
      text,
      familyId: PRODUCTION_NARRATION_FAMILY,
      presetVoice: 'Rachel'
    })
    if (request.endpointId !== 'fal-ai/elevenlabs/tts/eleven-v3' || request.uploads.length)
      throw new Error(
        'Narration request differs from the reviewed stock Rachel/ElevenLabs v3 contract'
      )
    hooks.report({ projectId, actId: act.actId, request, requestHash: hashVideoRequest(request) })
    const job = services.generation.submitBatch([request])[0]!
    hooks.report({ projectId, actId: act.actId, admittedJobIds: [job.id] })
    await hooks.waitForJobs([job.id])
    completed.push({ actId: act.actId, jobId: job.id })
  }
  return { selected, completed }
}
