import { createHash } from 'node:crypto'
import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  realpathSync,
  copyFileSync
} from 'node:fs'
import { resolve, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { z } from 'zod'
import type { AppServices } from '../../src/main/services/bootstrap'
import { submitGenerationRequestSchema } from '../../src/shared/domain/jobs'
import { productionBudgetConfigSchema } from '../../src/shared/domain/production-budget'

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const identifier = z.string().regex(/^[a-zA-Z0-9_-]+$/)
export const sceneExperimentSourceSchema = z
  .object({
    experimentId: identifier,
    projectId: z.string().uuid(),
    clips: z
      .array(
        z
          .object({
            id: identifier,
            title: z.string().min(1),
            slotId: z.string().uuid(),
            stillRevisionId: z.string().uuid(),
            stillSha256: z.string().regex(/^[a-f0-9]{64}$/),
            plannedDurationSeconds: z.number().positive().max(15),
            promptFile: z.string().min(1),
            segments: z
              .array(
                z.object({
                  id: identifier,
                  kind: z.enum(['spoken', 'inner']),
                  text: z.string().refine((value) => value.trim().length > 0, 'Empty speech'),
                  voiceId: z.string().uuid(),
                  ttsFamilyId: z.string().uuid(),
                  presetVoice: z.enum(['Rachel', 'Sarah'])
                })
              )
              .max(2)
          })
          .passthrough()
      )
      .length(5)
  })
  .passthrough()
  .superRefine((source, ctx) => {
    if (
      new Set(source.clips.map((c) => c.id)).size !== 5 ||
      new Set(source.clips.map((c) => c.slotId)).size !== 5
    )
      ctx.addIssue({ code: 'custom', message: 'Distinct clips required' })
    const segments = source.clips.flatMap((c) => c.segments)
    if (segments.length !== 5 || new Set(segments.map((s) => s.id)).size !== 5)
      ctx.addIssue({ code: 'custom', message: 'Exactly five distinct speech segments required' })
    for (const c of source.clips)
      if (
        c.segments.length === 2 &&
        (c.segments[0]!.kind !== 'spoken' || c.segments[1]!.kind !== 'inner')
      )
        ctx.addIssue({ code: 'custom', message: 'Spoken then INNER required' })
  })
export function referenceTiming(
  originalDuration: number,
  segments: Array<{ id: string; kind: string; durationSeconds: number }>
) {
  if (segments.some((s) => !Number.isFinite(s.durationSeconds) || s.durationSeconds <= 0))
    throw Error('Invalid measured audio duration')
  let cursor = 0.25
  const intervals = segments.map((s, i) => {
    const start = cursor
    cursor += s.durationSeconds
    const result = { ...s, start, end: cursor }
    if (i < segments.length - 1) cursor += 0.6
    return result
  })
  const duration = Math.ceil(Math.max(5, originalDuration, segments.length ? cursor + 0.75 : 0))
  if (duration > 15)
    throw Error(
      'Complete speech exceeds 15 seconds; no trim, speed change or automatic regeneration permitted'
    )
  return {
    duration,
    leadingSeconds: segments.length ? 0.25 : 0,
    trailingSeconds: segments.length ? duration - cursor : 0,
    intervals
  }
}
type Request = z.infer<typeof submitGenerationRequestSchema>
type Result = {
  jobId: string
  requestId: string | null
  revisionId: string
  sha256: string
  durationSeconds: number
  path: string
}
type Reference = { revisionId: string; sha256: string; timing: ReturnType<typeof referenceTiming> }
const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T
function save(path: string, value: unknown) {
  writeFileSync(path + '.tmp', JSON.stringify(value, null, 2) + '\n')
  renameSync(path + '.tmp', path)
}
function pinned(path: string, expected: string) {
  if (hash(readFileSync(path)) !== expected) throw Error('Pinned file changed: ' + path)
}
const ENDPOINT = 'minimax/h3-max/reference-to-video'
export const serviceRetryApprovalSchema = z
  .object({
    jobId: z.literal('62b045bb-6479-4c04-be1f-670b5ad880ff'),
    approvedPlanSha: z.string().regex(/^[a-f0-9]{64}$/),
    acceptedRequestId: z.literal('01a06d06-ca2d-7b80-8607-5f6e3f65fb62'),
    reason: z.literal('body: Downstream service unavailable')
  })
  .strict()
export const serviceReplacementApprovalSchema = serviceRetryApprovalSchema
  .extend({
    mode: z.literal('replacement-1'),
    experimentCeilingUsd: z.literal(10),
    providerEvidenceSha256: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .strict()
export function assertServiceRetryEligible(
  row: {
    state: string
    error_message: string | null
    resume_state: string | null
    fal_request_id: string | null
    result_asset_id: string | null
    attempt: number
  },
  alreadyUsed: boolean
) {
  if (alreadyUsed) throw Error('The one approved service retry was already used; no further rebuy')
  if (
    row.state !== 'failed' ||
    row.error_message !== 'body: Downstream service unavailable' ||
    row.resume_state !== 'downloading-result' ||
    row.fal_request_id !== '01a06d06-ca2d-7b80-8607-5f6e3f65fb62' ||
    row.result_asset_id !== null ||
    row.attempt !== 1
  )
    throw Error(
      'Only the first download failure with the original accepted request may resume; no resubmission'
    )
}

export async function runSceneDialogueExperiment(
  app: AppServices,
  dir: string,
  stage: string,
  approvedSha?: string
) {
  dir = realpathSync(dir)
  const manifestPath = resolve(dir, 'source-plan.json'),
    sourceBytes = readFileSync(manifestPath)
  const source = sceneExperimentSourceSchema.parse(JSON.parse(sourceBytes.toString())),
    sourceSha = hash(sourceBytes)
  const { db, projectPath } = app.projectSession.getOpenProjectContext(source.projectId)
  const projectRoot = realpathSync(projectPath)
  const local = (name: string) => {
    const p = resolve(dir, name)
    if (!p.startsWith(dir + sep)) throw Error('Experiment path escaped')
    return p
  }
  const revision = (id: string) => {
    const row = db
      .prepare(
        'SELECT r.*,a.project_id FROM asset_revisions r JOIN assets a ON a.id=r.asset_id WHERE r.id=?'
      )
      .get<{
        id: string
        relative_path: string
        project_id: string
        width: number
        height: number
        duration_seconds: number
        provenance: string
      }>(id)
    if (!row || row.project_id !== source.projectId) throw Error('Missing project revision')
    const path = realpathSync(resolve(projectRoot, row.relative_path))
    if (!path.startsWith(projectRoot + sep)) throw Error('Media escaped project copy')
    return { ...row, path }
  }
  const checkSources = () => {
    pinned(manifestPath, sourceSha)
    for (const clip of source.clips) {
      const r = revision(clip.stillRevisionId)
      pinned(r.path, clip.stillSha256)
    }
  }
  checkSources()
  if (stage === 'reconcile-experiment') {
    const expected = new Set([
      ...source.clips.flatMap((clip) =>
        clip.segments.map((segment) => source.experimentId + '-audio-' + segment.id)
      ),
      ...source.clips.map((clip) => source.experimentId + '-video-' + clip.id),
      source.experimentId + '-video-' + source.clips[2]!.id + '-replacement-1'
    ])
    const jobs = db
      .prepare(
        'SELECT id,state,fal_request_id,endpoint_id,provenance_json FROM generation_jobs WHERE project_id=?'
      )
      .all<{
        id: string
        state: string
        fal_request_id: string | null
        endpoint_id: string
        provenance_json: string
      }>(source.projectId)
      .filter((job) => {
        const settings = JSON.parse(job.provenance_json).normalizedSettings
        return (
          String(settings?.experimentId ?? '').startsWith(source.experimentId + '-') &&
          settings?.sourceSha === sourceSha
        )
      })
    if (
      jobs.length !== 11 ||
      new Set(jobs.map((job) => JSON.parse(job.provenance_json).normalizedSettings.experimentId))
        .size !== 11 ||
      jobs.some(
        (job) => !expected.has(JSON.parse(job.provenance_json).normalizedSettings.experimentId)
      )
    )
      throw Error('Expected exactly the eleven frozen experiment jobs')
    if (
      jobs.some(
        (job) => !['succeeded', 'failed', 'cancelled'].includes(job.state) || !job.fal_request_id
      ) ||
      new Set(jobs.map((job) => job.fal_request_id)).size !== 11
    )
      throw Error('Experiment must be drained with eleven distinct accepted request IDs')
    const initial = app.budget.getSnapshot()
    if (!initial) throw Error('Missing campaign budget')
    const requestIds = new Set(jobs.map((job) => job.fal_request_id!))
    const progress: Array<{ jobId: string; requestId: string; reconciledCount: number }> = []
    let reconciledCount = 0
    const checkpoint = (error?: string) => {
      const snapshot = app.budget.getSnapshot(initial.campaignId)
      save(local('budget-after.json'), {
        at: new Date().toISOString(),
        experimentId: source.experimentId,
        sourceSha,
        reconciledCount,
        completedRequests: progress,
        totalRequests: jobs.length,
        error: error ?? null,
        snapshot,
        experimentReservations: snapshot?.reservations.filter(
          (reservation) => reservation.requestId && requestIds.has(reservation.requestId)
        )
      })
    }
    checkpoint()
    for (const job of jobs) {
      try {
        const count = await app.budgetPricing.reconcile(
          app.budget,
          initial.campaignId,
          job.fal_request_id!
        )
        reconciledCount += count
        progress.push({ jobId: job.id, requestId: job.fal_request_id!, reconciledCount: count })
        checkpoint()
        console.log(
          JSON.stringify({
            stage,
            requestId: job.fal_request_id,
            reconciledCount: count,
            completedRequests: progress.length
          })
        )
      } catch (error) {
        checkpoint(String(error))
        throw error
      }
    }
    return
  }
  const clipKey = (clip: (typeof source.clips)[number]) =>
    String(source.clips.indexOf(clip) + 1).padStart(2, '0')
  const resultPath = (id: string) => local(id + '-result.json')
  const results = () =>
    source.clips.flatMap((c) => c.segments).map((s) => read<Result>(resultPath('audio-' + s.id)))
  const planPath = (kind: string) => local(kind + '-plan.json')
  type Plan = {
    sourceSha: string
    requests: Request[]
    files: Array<{ revisionId: string; sha256: string }>
    estimates: number[]
    rules: z.infer<typeof productionBudgetConfigSchema>['pricingRules']
  }
  async function plan(kind: 'audio' | 'video') {
    const requests: Request[] = [],
      files: Plan['files'] = [],
      rules: Plan['rules'] = [],
      estimates: number[] = []
    for (const clip of source.clips) {
      if (kind === 'audio')
        for (const segment of clip.segments) {
          const prepared = app.voices.preparePresetJob(
            source.projectId,
            segment.voiceId,
            segment.ttsFamilyId,
            segment.presetVoice,
            segment.text
          )
          if (
            prepared.endpointId !== 'fal-ai/elevenlabs/tts/eleven-v3' ||
            prepared.providerInput.text !== segment.text ||
            prepared.providerInput.voice !== segment.presetVoice ||
            prepared.uploads.length
          )
            throw Error('Unexpected ElevenLabs request')
          requests.push(
            submitGenerationRequestSchema.parse({
              ...prepared,
              ownerType: 'free',
              ownerId: null,
              attachToSlot: false,
              displayName: clip.title + ' — ' + segment.kind + ' experiment',
              provenance: {
                ...prepared.provenance,
                normalizedSettings: {
                  ...prepared.provenance.normalizedSettings,
                  experimentId: source.experimentId + '-audio-' + segment.id,
                  sourceSha,
                  sourceSlotId: clip.slotId,
                  segmentKind: segment.kind
                }
              }
            })
          )
        }
      else {
        const ref = read<Reference>(local('reference-' + clipKey(clip) + '.json'))
        if (
          !Number.isInteger(ref.timing.duration) ||
          ref.timing.duration < Math.max(5, Math.ceil(clip.plannedDurationSeconds)) ||
          ref.timing.duration > 15 ||
          (!clip.segments.length &&
            ref.timing.duration !== referenceTiming(clip.plannedDurationSeconds, []).duration)
        )
          throw Error('Reference duration outside frozen scene timing')
        const image = revision(clip.stillRevisionId)
        files.push({ revisionId: image.id, sha256: clip.stillSha256 })
        const prompt = readFileSync(local(clip.promptFile), 'utf8').trim()
        if (!prompt || clip.segments.some((s) => !prompt.includes(s.text)))
          throw Error('Reviewed prompt must contain each complete speech segment')
        const uploads = [{ payloadPath: 'reference_image_urls[]', revisionId: image.id }]
        if (clip.segments.length) {
          const audio = revision(ref.revisionId)
          pinned(audio.path, ref.sha256)
          const referenceProvenance = JSON.parse(audio.provenance)
          if (
            referenceProvenance.sourceSha !== sourceSha ||
            JSON.stringify(referenceProvenance.timing) !== JSON.stringify(ref.timing)
          )
            throw Error('Reference timing/source provenance changed')
          files.push({ revisionId: audio.id, sha256: ref.sha256 })
          uploads.push({ payloadPath: 'reference_audio_urls[]', revisionId: audio.id })
        }
        const tokens =
          (image.width * image.height) / 1024 +
          (clip.segments.length ? ref.timing.duration * 80 : 0)
        const bound =
          Math.ceil(
            (ref.timing.duration * 0.08 + Math.max(0, Math.ceil((tokens - 4096) / 1000)) * 0.02) *
              1.25 *
              100
          ) / 100
        if (!Number.isFinite(bound) || bound > 1.5)
          throw Error('Video conservative bound exceeds $1.50')
        const providerInput = {
          prompt,
          prompt_expansion_mode: 'balanced',
          duration: ref.timing.duration,
          resolution: '768P',
          aspect_ratio: '16:9',
          enable_safety_checker: true
        }
        requests.push(
          submitGenerationRequestSchema.parse({
            projectId: source.projectId,
            ownerType: 'free',
            ownerId: null,
            mediaKind: 'video',
            familyId: 'c7eb5d76-d14c-5e02-bc7e-349449c25966',
            endpointId: ENDPOINT,
            capability: 'reference-to-video',
            providerInput,
            uploads,
            attachToSlot: false,
            displayName: clip.title + ' — complete scene speech experiment',
            provenance: {
              promptLayers: [],
              effectivePrompt: prompt,
              referenceRevisionIds: uploads.map((u) => u.revisionId),
              normalizedSettings: {
                experimentId: source.experimentId + '-video-' + clip.id,
                sourceSha,
                sourceSlotId: clip.slotId,
                conservativeUsd: bound,
                timing: ref.timing
              }
            }
          })
        )
        rules.push({
          endpointId: ENDPOINT,
          unit: 'compute seconds',
          match: {
            prompt,
            prompt_expansion_mode: 'balanced',
            duration: ref.timing.duration,
            resolution: '768P'
          },
          calculation: { kind: 'fixed', units: 8824 },
          minimumUnitPriceUsd: 0.00017,
          minimumRequestUsd: 0,
          safetyMultiplier: 1,
          evidence: `Exact isolated scene request; pinned image/audio, computed conservative bound $${bound}; synthetic reservation $1.50008, not runtime. 768P $0.08/s + pooled reference excess $0.02/1000 tokens; 4096 included. https://fal.ai/models/minimax/h3-max/reference-to-video`
        })
      }
    }
    const budget = app.budget.getSnapshot()
    if (!budget?.enabled || budget.capUsd !== 250 || budget.uncertainCount)
      throw Error('Budget unavailable/uncertain')
    if (kind === 'video' && budget.pricingRules.some((r) => r.endpointId === ENDPOINT))
      throw Error('Existing H3 pricing override must be removed first')
    for (const request of requests) {
      const estimate = await app.budgetPricing.estimate(
        request.endpointId,
        request.providerInput,
        kind === 'video' ? rules : budget.pricingRules
      )
      estimates.push(estimate.estimatedUsd)
    }
    const reserve = estimates.reduce((a, b) => a + b, 0)
    if (reserve > (kind === 'audio' ? 0.5 : 7.5005) || reserve > budget.remainingUsd)
      throw Error('Stage reservation exceeds bounded scene allocation')
    if (existsSync(planPath(kind)))
      throw Error('Plan already frozen; inspect existing plan instead of overwriting')
    save(planPath(kind), { sourceSha, requests, files, estimates, rules } satisfies Plan)
    console.log(
      JSON.stringify({ stage, sha256: hash(readFileSync(planPath(kind))), reservationUsd: reserve })
    )
  }
  if (stage === 'plan-audio' || stage === 'plan-video') {
    await plan(stage === 'plan-audio' ? 'audio' : 'video')
    return
  }
  if (stage === 'build-reference') {
    const audioPlan = read<Plan>(planPath('audio'))
    if (audioPlan.sourceSha !== sourceSha) throw Error('Audio plan source changed')
    const audioPlanSha = hash(readFileSync(planPath('audio')))
    const audio = results()
    for (const [i, result] of audio.entries()) {
      const job = db
        .prepare('SELECT provenance_json,result_asset_id,state FROM generation_jobs WHERE id=?')
        .get<{ provenance_json: string; result_asset_id: string; state: string }>(result.jobId)
      const settings = job && JSON.parse(job.provenance_json).normalizedSettings
      if (
        !job ||
        job.state !== 'succeeded' ||
        settings?.approvedPlanSha !== audioPlanSha ||
        settings?.sourceSha !== sourceSha ||
        settings?.experimentId !== audioPlan.requests[i]?.provenance.normalizedSettings.experimentId
      )
        throw Error('Audio result is not from frozen segment job')
      const owned = db
        .prepare('SELECT asset_id FROM asset_revisions WHERE id=?')
        .get<{ asset_id: string }>(result.revisionId)
      if (owned?.asset_id !== job.result_asset_id)
        throw Error('Audio result revision is not owned by frozen job')
    }
    audio.forEach((r) => pinned(revision(r.revisionId).path, r.sha256))
    for (const clip of source.clips) {
      const target = local('reference-' + clipKey(clip) + '.json')
      if (existsSync(target)) {
        const ref = read<Reference>(target)
        if (clip.segments.length) {
          const r = revision(ref.revisionId)
          pinned(r.path, ref.sha256)
          const provenance = JSON.parse(r.provenance)
          if (
            provenance.sourceSha !== sourceSha ||
            JSON.stringify(provenance.timing) !== JSON.stringify(ref.timing) ||
            JSON.stringify(provenance.sourceRevisionIds) !==
              JSON.stringify(
                clip.segments.map((s) => read<Result>(resultPath('audio-' + s.id)).revisionId)
              )
          )
            throw Error('Reference provenance changed')
        }
        continue
      }
      const segments = clip.segments.map((s) => {
        const r = read<Result>(resultPath('audio-' + s.id))
        return { ...s, ...r }
      })
      for (const segment of segments) {
        const measured = Number(
          execFileSync(
            'ffprobe',
            [
              '-v',
              'error',
              '-show_entries',
              'format=duration',
              '-of',
              'default=noprint_wrappers=1:nokey=1',
              revision(segment.revisionId).path
            ],
            { encoding: 'utf8' }
          ).trim()
        )
        if (!Number.isFinite(measured) || measured <= 0) throw Error('Unmeasurable audio')
        segment.durationSeconds = measured
      }
      const timing = referenceTiming(clip.plannedDurationSeconds, segments)
      if (!segments.length) {
        save(target, { revisionId: '', sha256: '', timing })
        continue
      }
      const output = local('reference-' + clipKey(clip) + '.wav')
      const args = [
        '-v',
        'error',
        '-y',
        ...segments.flatMap((s) => ['-i', revision(s.revisionId).path])
      ]
      const filters = timing.intervals.map(
        (s, i) =>
          `[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono,adelay=${Math.round(s.start * 1000)}:all=1[a${i}]`
      )
      filters.push(
        timing.intervals.map((_, i) => `[a${i}]`).join('') +
          `amix=inputs=${segments.length}:normalize=0,apad=whole_dur=${timing.duration}[out]`
      )
      execFileSync('ffmpeg', [
        ...args,
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[out]',
        '-c:a',
        'pcm_s16le',
        output
      ])
      checkSources()
      const ingested = await app.media.ingestGenerated(
        source.projectId,
        output,
        clip.title + ' — timed full dialogue/INNER reference',
        {
          jobId: source.experimentId + '-reference-' + clip.id,
          sourceSha,
          timing,
          sourceRevisionIds: segments.map((s) => s.revisionId)
        }
      )
      const r = revision(ingested.revision.id)
      const provenance = JSON.parse(r.provenance)
      if (
        provenance.sourceSha !== sourceSha ||
        JSON.stringify(provenance.timing) !== JSON.stringify(timing) ||
        JSON.stringify(provenance.sourceRevisionIds) !==
          JSON.stringify(segments.map((s) => s.revisionId))
      )
        throw Error('Recovered reference ingestion belongs to different source')
      save(target, { revisionId: r.id, sha256: hash(readFileSync(r.path)), timing })
    }
    return
  }
  if (stage !== 'execute-audio' && stage !== 'execute-video') throw Error('Unknown stage')
  const kind = stage === 'execute-audio' ? 'audio' : 'video',
    path = planPath(kind)
  if (!approvedSha || hash(readFileSync(path)) !== approvedSha)
    throw Error('Exact --approved-sha required')
  const frozen = read<Plan>(path)
  const retryApprovalPath = local('service-unavailable-retry-approval.json')
  const retryApproval =
    kind === 'video' && existsSync(retryApprovalPath)
      ? serviceRetryApprovalSchema.parse(read<unknown>(retryApprovalPath))
      : null
  const replacementPath = local('service-unavailable-replacement-approval.json')
  const replacementApproval =
    kind === 'video' && existsSync(replacementPath)
      ? serviceReplacementApprovalSchema.parse(read<unknown>(replacementPath))
      : null
  if (replacementApproval && replacementApproval.approvedPlanSha !== approvedSha)
    throw Error('Replacement approval belongs to another plan')
  if (retryApproval && retryApproval.approvedPlanSha !== approvedSha)
    throw Error('Retry approval belongs to another frozen plan')
  if (frozen.sourceSha !== sourceSha) throw Error('Source changed after plan')
  const ids =
    kind === 'audio'
      ? source.clips.flatMap((c) => c.segments.map((s) => s.id))
      : source.clips.map((c) => clipKey(c))
  const foreignActive = db
    .prepare(
      "SELECT id,provenance_json FROM generation_jobs WHERE state NOT IN ('succeeded','failed','cancelled')"
    )
    .all<{ id: string; provenance_json: string }>()
    .filter(
      (job) =>
        !String(JSON.parse(job.provenance_json).normalizedSettings?.experimentId ?? '').startsWith(
          source.experimentId + '-'
        )
    )
  if (foreignActive.length)
    throw Error('Unrelated active project jobs; refuse experiment execution/recovery')
  const oldConfig = productionBudgetConfigSchema.parse(app.budget.getSnapshot())
  if (!oldConfig.enabled || oldConfig.capUsd !== 250 || app.budget.getSnapshot()!.uncertainCount)
    throw Error('Budget unavailable/uncertain')
  const backup = local('video-budget-before.json')
  let restore = oldConfig
  if (kind === 'video') {
    if (existsSync(backup)) {
      restore = productionBudgetConfigSchema.parse(read<unknown>(backup))
      const current = JSON.stringify(oldConfig.pricingRules)
      if (
        current !== JSON.stringify(restore.pricingRules) &&
        current !== JSON.stringify([...restore.pricingRules, ...frozen.rules])
      )
        throw Error('Budget rules changed outside experiment')
    } else {
      if (oldConfig.pricingRules.some((r) => r.endpointId === ENDPOINT))
        throw Error('Unexpected H3 override')
      save(backup, oldConfig)
    }
    app.budget.configure({ ...restore, pricingRules: [...restore.pricingRules, ...frozen.rules] })
  }
  try {
    for (const [index, raw] of frozen.requests.entries()) {
      checkSources()
      for (const file of frozen.files) pinned(revision(file.revisionId).path, file.sha256)
      const request = submitGenerationRequestSchema.parse(raw),
        id = kind + '-' + ids[index]
      let experimentId = request.provenance.normalizedSettings.experimentId
      const replacing = Boolean(replacementApproval && kind === 'video' && ids[index] === '03')
      const admissionId = replacing ? id + '-replacement-1' : id
      if (replacing) {
        const approval = replacementApproval!
        const proofPath = local('qa/video-03-provider-failure.json')
        pinned(proofPath, approval.providerEvidenceSha256)
        const proof = read<{
          requestId: string
          status: { status: string; request_id: string }
          result: { status: number; body: { detail: Array<{ type: string }> } }
        }>(proofPath)
        if (
          proof.requestId !== approval.acceptedRequestId ||
          proof.status.request_id !== approval.acceptedRequestId ||
          proof.status.status !== 'COMPLETED' ||
          proof.result.status !== 504 ||
          !proof.result.body.detail.some(
            (detail) => detail.type === 'downstream_service_unavailable'
          )
        )
          throw Error('Provider did not confirm terminal service-unavailable failure')
        const original = db
          .prepare('SELECT * FROM generation_jobs WHERE id=?')
          .get<Record<string, unknown>>(approval.jobId)
        if (
          !original ||
          original.state !== 'failed' ||
          original.attempt !== 2 ||
          original.error_message !== approval.reason ||
          original.fal_request_id !== approval.acceptedRequestId ||
          original.result_asset_id !== null ||
          original.owner_type !== 'free' ||
          (original.owner_id !== null && original.owner_id !== '')
        )
          throw Error('Original job is not the exact twice-failed accepted request')
        const provenance = JSON.parse(String(original.provenance_json)),
          input = JSON.parse(String(original.provider_input))
        if (
          original.project_id !== source.projectId ||
          original.endpoint_id !== request.endpointId ||
          original.model_family_id !== request.familyId ||
          provenance.normalizedSettings?.experimentId !== experimentId ||
          provenance.normalizedSettings?.approvedPlanSha !== approvedSha ||
          provenance.normalizedSettings?.sourceSha !== sourceSha ||
          provenance.effectivePrompt !== request.provenance.effectivePrompt ||
          Object.entries(request.providerInput).some(
            ([key, value]) => JSON.stringify(input[key]) !== JSON.stringify(value)
          )
        )
          throw Error('Replacement source/input differs from original frozen request')
        const originalLedger = app.budget
          .pendingBilling(restore.campaignId)
          .filter(
            (item) =>
              item.requestId === approval.acceptedRequestId &&
              item.endpointId === request.endpointId
          )
        if (originalLedger.length !== 1)
          throw Error('Original billing evidence missing; preserve hold')
        if (
          frozen.estimates.reduce((a, b) => a + b, 0) + 0.500005 + 1.5001 >
          approval.experimentCeilingUsd
        )
          throw Error('Replacement exceeds scene reservation ceiling')
        const evidence = local('service-unavailable-replacement-original.json')
        if (!existsSync(evidence))
          save(evidence, {
            approval,
            original,
            originalLedger,
            events: db
              .prepare('SELECT * FROM job_events WHERE job_id=? ORDER BY created_at,rowid')
              .all(approval.jobId)
          })
        experimentId = String(experimentId) + '-replacement-1'
        request.provenance.normalizedSettings.experimentId = experimentId
        request.provenance.normalizedSettings.replacesFailedJobId = approval.jobId
        request.provenance.normalizedSettings.originalAcceptedRequestId = approval.acceptedRequestId
      }
      if (
        request.ownerType !== 'free' ||
        request.ownerId !== null ||
        request.attachToSlot !== false ||
        request.projectId !== source.projectId
      )
        throw Error('Experiment must remain free and unattached')
      const matches = db
        .prepare(
          "SELECT id,provenance_json,state,fal_request_id,endpoint_id,model_family_id AS family_id,owner_type,owner_id FROM generation_jobs WHERE project_id=? AND json_extract(provenance_json,'$.normalizedSettings.experimentId')=?"
        )
        .all<{
          id: string
          provenance_json: string
          state: string
          fal_request_id: string | null
          endpoint_id: string
          family_id: string
          owner_type: string
          owner_id: string | null
        }>(source.projectId, experimentId)
      if (matches.length > 1) throw Error('Duplicate experiment jobs')
      request.provenance.normalizedSettings.approvedPlanSha = approvedSha
      if (
        matches[0] &&
        JSON.parse(matches[0].provenance_json).normalizedSettings?.approvedPlanSha !== approvedSha
      )
        throw Error('Existing job belongs to a different frozen plan')
      if (matches[0]) {
        const old = matches[0],
          provenance = JSON.parse(old.provenance_json)
        if (
          provenance.normalizedSettings?.sourceSha !== sourceSha ||
          provenance.effectivePrompt !== request.provenance.effectivePrompt ||
          old.endpoint_id !== request.endpointId ||
          old.family_id !== request.familyId ||
          old.owner_type !== 'free' ||
          (old.owner_id !== null && old.owner_id !== '')
        )
          throw Error('Frozen job identity mismatch')
        if (
          retryApproval?.jobId === old.id &&
          old.fal_request_id !== retryApproval.acceptedRequestId
        )
          throw Error('Original accepted request changed; no rebuy')
        if (!['succeeded', 'failed', 'cancelled'].includes(old.state)) {
          if (!old.fal_request_id)
            throw Error('Unaccepted or uncertain saved job requires manual recovery')
          await app.generation.recover(source.projectId)
        }
      }
      let jobId = matches[0]?.id
      if (!jobId) {
        const intent = local(admissionId + '-intent.json')
        if (existsSync(intent))
          throw Error('Admission intent exists without job; manual recovery required, no rebuy')
        if (app.budget.getSnapshot()!.uncertainCount)
          throw Error('Uncertain charge; stop admission')
        const estimate = await app.budgetPricing.estimate(
          request.endpointId,
          request.providerInput,
          app.budget.getSnapshot()!.pricingRules
        )
        if (estimate.estimatedUsd > (kind === 'audio' ? 0.100001 : 1.5001))
          throw Error('Live price exceeds per-request experiment ceiling')
        checkSources()
        for (const file of frozen.files) pinned(revision(file.revisionId).path, file.sha256)
        save(intent, { approvedSha, experimentId, request })
        jobId = app.generation.submitBatch([request])[0]!.id
        save(local(admissionId + '-admission.json'), { jobId, approvedSha, experimentId })
      }
      if (retryApproval?.jobId === jobId && matches[0]?.state === 'failed') {
        const failed = db.prepare('SELECT * FROM generation_jobs WHERE id=?').get<{
          state: string
          error_message: string | null
          resume_state: string | null
          fal_request_id: string | null
          result_asset_id: string | null
          attempt: number
        }>(jobId)!
        const retryIntent = local('service-unavailable-retry-intent.json')
        assertServiceRetryEligible(failed, existsSync(retryIntent))
        const ledger = app.budget
          .pendingBilling(restore.campaignId)
          .filter(
            (item) =>
              item.requestId === retryApproval.acceptedRequestId &&
              item.endpointId === request.endpointId
          )
        if (ledger.length !== 1)
          throw Error('Original accepted request missing from campaign billing ledger')
        const estimate = await app.budgetPricing.estimate(
          request.endpointId,
          request.providerInput,
          app.budget.getSnapshot()!.pricingRules
        )
        if (estimate.estimatedUsd > 1.5001 || app.budget.getSnapshot()!.uncertainCount)
          throw Error('Retry exceeds price ceiling or budget has uncertain charges')
        checkSources()
        for (const file of frozen.files) pinned(revision(file.revisionId).path, file.sha256)
        const events = db
          .prepare('SELECT * FROM job_events WHERE job_id=? ORDER BY created_at,rowid')
          .all(jobId)
        // Exclusive durable intent precedes the service mutation. A crash here
        // requires manual inspection; never spend again by guessing.
        writeFileSync(
          retryIntent,
          JSON.stringify(
            {
              at: new Date().toISOString(),
              approval: retryApproval,
              priorJob: failed,
              priorEvents: events,
              originalBilling: ledger,
              estimate,
              request
            },
            null,
            2
          ) + '\n',
          { flag: 'wx' }
        )
        const retried = app.generation.retry(jobId)
        if (retried.falRequestId !== retryApproval.acceptedRequestId)
          throw Error('Recovery failed to retain accepted request')
        save(local('service-unavailable-retry-admission.json'), {
          at: new Date().toISOString(),
          jobId: retried.id,
          state: retried.state,
          approval: retryApproval
        })
        console.log(
          JSON.stringify({
            manualServiceRetry: true,
            jobId,
            originalRequestId: retryApproval.acceptedRequestId
          })
        )
      }
      while (true) {
        const row = db
          .prepare(
            'SELECT state,error_message,result_asset_id,fal_request_id FROM generation_jobs WHERE id=?'
          )
          .get<{
            state: string
            error_message: string | null
            result_asset_id: string | null
            fal_request_id: string | null
          }>(jobId)!
        if (
          retryApproval?.jobId === jobId &&
          row.fal_request_id !== retryApproval.acceptedRequestId
        )
          throw Error('Accepted request changed during recovery; no rebuy')
        if (['failed', 'cancelled'].includes(row.state))
          throw Error(
            `Job ${jobId} terminal ${row.state}: ${row.error_message}; no automatic retry`
          )
        if (row.state === 'succeeded') {
          const asset = db
              .prepare('SELECT active_revision_id FROM assets WHERE id=?')
              .get<{ active_revision_id: string }>(row.result_asset_id)!,
            r = revision(asset.active_revision_id)
          const result: Result = {
            jobId,
            requestId: row.fal_request_id,
            revisionId: r.id,
            sha256: hash(readFileSync(r.path)),
            durationSeconds: r.duration_seconds,
            path: r.path
          }
          if (
            existsSync(resultPath(id)) &&
            JSON.stringify(read<Result>(resultPath(id))) !== JSON.stringify(result)
          )
            throw Error('Completed result evidence changed')
          save(resultPath(id), result)
          copyFileSync(
            r.path,
            local(
              kind === 'audio' ? 'segment-' + ids[index] + '.mp3' : 'video-' + ids[index] + '.mp4'
            )
          )
          if (row.fal_request_id)
            await app.budgetPricing.reconcile(app.budget, restore.campaignId, row.fal_request_id)
          console.log(JSON.stringify({ stage, id, ...result }))
          break
        }
        await new Promise((r) => setTimeout(r, 1500))
      }
    }
  } finally {
    try {
      await app.generation.shutdown()
    } finally {
      if (kind === 'video') app.budget.configure(restore)
    }
  }
}
