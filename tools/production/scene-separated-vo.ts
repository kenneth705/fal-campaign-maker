import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { resolve, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { z } from 'zod'
import type { AppServices } from '../../src/main/services/bootstrap'
import { submitGenerationRequestSchema } from '../../src/shared/domain/jobs'
import { productionBudgetConfigSchema } from '../../src/shared/domain/production-budget'
const ENDPOINT = 'minimax/h3-max/reference-to-video'
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
export const separatedVoSourceSchema = z
  .object({
    experimentId: z.literal('act1-scene1-separated-vo-20260904'),
    projectId: z.string().uuid(),
    slotId: z.string().uuid(),
    stillRevisionId: z.string().uuid(),
    stillSha256: z.string().regex(/^[a-f0-9]{64}$/),
    sourceAudioRevisionId: z.string().uuid(),
    sourceAudioSha256: z.string().regex(/^[a-f0-9]{64}$/),
    sourceAudioJobId: z.string().uuid(),
    sourceAudioExperimentId: z.literal('act1-scene1-dialogue-20260904-audio-01-spoken'),
    spokenText: z.string().min(1),
    durationSeconds: z.literal(12)
  })
  .passthrough()
type Source = z.infer<typeof separatedVoSourceSchema>
const read = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8')) as T
const save = (p: string, v: unknown) => {
  writeFileSync(p + '.tmp', JSON.stringify(v, null, 2) + '\n')
  renameSync(p + '.tmp', p)
}
const pin = (p: string, s: string) => {
  if (sha(readFileSync(p)) !== s) throw Error('Pinned bytes changed: ' + p)
}
export function separatedVoRequest(
  source: Source,
  sourceSha: string,
  referenceId: string,
  prompt: string
) {
  if (
    !prompt.includes(source.spokenText) ||
    (/<d>/g.test(prompt) && (prompt.match(/<d>/g) || []).length !== 1) ||
    /Polite costs nothing|Losing my temper|INNER/i.test(prompt)
  )
    throw Error('Prompt must contain only the reviewed spoken line')
  return submitGenerationRequestSchema.parse({
    projectId: source.projectId,
    ownerType: 'free',
    ownerId: null,
    mediaKind: 'video',
    familyId: 'c7eb5d76-d14c-5e02-bc7e-349449c25966',
    endpointId: ENDPOINT,
    capability: 'reference-to-video',
    providerInput: {
      prompt,
      prompt_expansion_mode: 'balanced',
      duration: 12,
      resolution: '768P',
      aspect_ratio: '16:9',
      enable_safety_checker: true
    },
    uploads: [
      { payloadPath: 'reference_image_urls[]', revisionId: source.stillRevisionId },
      { payloadPath: 'reference_audio_urls[]', revisionId: referenceId }
    ],
    attachToSlot: false,
    displayName: 'An Impossible Total — spoken-only experiment',
    provenance: {
      promptLayers: [],
      effectivePrompt: prompt,
      referenceRevisionIds: [source.stillRevisionId, referenceId],
      normalizedSettings: {
        experimentId: source.experimentId,
        sourceSha,
        sourceSlotId: source.slotId,
        spokenOnly: true
      }
    }
  })
}
type Reference = {
  revisionId: string
  sha256: string
  sourceSha: string
  sourceAudioRevisionId: string
  durationSeconds: number
}
type Plan = {
  sourceSha: string
  reference: Reference
  request: ReturnType<typeof separatedVoRequest>
  rule: z.infer<typeof productionBudgetConfigSchema>['pricingRules'][number]
  estimateUsd: number
  conservativeUsd: number
}
export async function runSeparatedVo(
  app: AppServices,
  dir: string,
  stage: string,
  approvedSha?: string
) {
  dir = realpathSync(dir)
  const sourcePath = resolve(dir, 'source.json'),
    bytes = readFileSync(sourcePath),
    source = separatedVoSourceSchema.parse(JSON.parse(bytes.toString())),
    sourceSha = sha(bytes)
  const { db, projectPath } = app.projectSession.getOpenProjectContext(source.projectId),
    root = realpathSync(projectPath)
  const revision = (id: string) => {
    const r = db
      .prepare(
        'SELECT r.*,a.project_id FROM asset_revisions r JOIN assets a ON a.id=r.asset_id WHERE r.id=?'
      )
      .get<{
        id: string
        asset_id: string
        project_id: string
        relative_path: string
        duration_seconds: number
        width: number
        height: number
        provenance: string
      }>(id)
    if (!r || r.project_id !== source.projectId) throw Error('Foreign/missing revision')
    const path = realpathSync(resolve(root, r.relative_path))
    if (!path.startsWith(root + sep)) throw Error('Revision outside project')
    return { ...r, path }
  }
  const check = () => {
    pin(sourcePath, sourceSha)
    pin(revision(source.stillRevisionId).path, source.stillSha256)
    const audio = revision(source.sourceAudioRevisionId)
    pin(audio.path, source.sourceAudioSha256)
    const job = db
      .prepare(
        'SELECT state,result_asset_id,provenance_json,endpoint_id FROM generation_jobs WHERE id=? AND project_id=?'
      )
      .get<{
        state: string
        result_asset_id: string
        provenance_json: string
        endpoint_id: string
      }>(source.sourceAudioJobId, source.projectId)
    const provenance = job && JSON.parse(job.provenance_json)
    if (
      !job ||
      job.state !== 'succeeded' ||
      job.result_asset_id !== audio.asset_id ||
      job.endpoint_id !== 'fal-ai/elevenlabs/tts/eleven-v3' ||
      provenance.effectivePrompt !== source.spokenText ||
      provenance.normalizedSettings?.experimentId !== source.sourceAudioExperimentId
    )
      throw Error('Source is not the exact original spoken-only job')
  }
  check()
  const refPath = resolve(dir, 'reference.json'),
    planPath = resolve(dir, 'plan.json')
  if (stage === 'prepare') {
    if (existsSync(refPath)) {
      const ref = read<Reference>(refPath)
      if (ref.sourceSha !== sourceSha) throw Error('Reference source changed')
      pin(revision(ref.revisionId).path, ref.sha256)
      return
    }
    const audio = revision(source.sourceAudioRevisionId)
    const duration = Number(
      execFileSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          audio.path
        ],
        { encoding: 'utf8' }
      ).trim()
    )
    if (!Number.isFinite(duration) || duration <= 0 || duration > 11.5)
      throw Error('Source speech cannot fit without trimming')
    const path = resolve(dir, 'reference.wav')
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-i',
      audio.path,
      '-af',
      'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono,adelay=250:all=1,apad=whole_dur=12',
      '-c:a',
      'pcm_s16le',
      path
    ])
    check()
    const prior = db
      .prepare("SELECT id FROM asset_revisions WHERE json_extract(provenance,'$.experimentId')=?")
      .all<{ id: string }>(source.experimentId + '-reference')
    if (prior.length > 1) throw Error('Duplicate reference ingestions')
    let id = prior[0]?.id
    if (!id) {
      const ingested = await app.media.ingestGenerated(
        source.projectId,
        path,
        'Spoken-only reference — silence to12seconds',
        {
          experimentId: source.experimentId + '-reference',
          sourceSha,
          sourceAudioRevisionId: source.sourceAudioRevisionId,
          leadingSeconds: 0.25,
          durationSeconds: 12
        }
      )
      id = ingested.revision.id
    }
    const ref = revision(id),
      provenance = JSON.parse(ref.provenance)
    if (
      provenance.sourceSha !== sourceSha ||
      provenance.sourceAudioRevisionId !== source.sourceAudioRevisionId ||
      sha(readFileSync(ref.path)) !== sha(readFileSync(path))
    )
      throw Error('Recovered reference differs')
    save(refPath, {
      revisionId: id,
      sha256: sha(readFileSync(ref.path)),
      sourceSha,
      sourceAudioRevisionId: source.sourceAudioRevisionId,
      durationSeconds: ref.duration_seconds
    } satisfies Reference)
    return
  }
  const reference = read<Reference>(refPath),
    audio = revision(reference.revisionId),
    image = revision(source.stillRevisionId)
  pin(audio.path, reference.sha256)
  if (
    reference.sourceSha !== sourceSha ||
    reference.sourceAudioRevisionId !== source.sourceAudioRevisionId ||
    Math.abs(audio.duration_seconds - 12) > 0.001
  )
    throw Error('Reference mismatch')
  const prompt = readFileSync(resolve(dir, 'prompt.txt'), 'utf8').trim(),
    request = separatedVoRequest(source, sourceSha, reference.revisionId, prompt),
    budget = app.budget.getSnapshot()
  if (
    !budget?.enabled ||
    budget.capUsd !== 250 ||
    budget.uncertainCount ||
    !app.budget.context(source.projectId)
  )
    throw Error('Campaign budget unavailable or uncertain')
  if (stage === 'plan') {
    if (existsSync(planPath)) throw Error('Plan frozen already; no overwrite')
    if (budget.pricingRules.some((r) => r.endpointId === ENDPOINT))
      throw Error('Unexpected H3 override')
    const bound =
      Math.ceil(
        (12 * 0.08 +
          Math.max(0, Math.ceil(((image.width * image.height) / 1024 + 12 * 80 - 4096) / 1000)) *
            0.02) *
          1.25 *
          100
      ) / 100
    if (!Number.isFinite(bound) || bound > 1.5) throw Error('Conservative cost exceeds1.50')
    const rule: Plan['rule'] = {
      endpointId: ENDPOINT,
      unit: 'compute seconds',
      match: { prompt, prompt_expansion_mode: 'balanced', duration: 12, resolution: '768P' },
      calculation: { kind: 'fixed', units: 8824 },
      minimumUnitPriceUsd: 0.00017,
      minimumRequestUsd: 0,
      safetyMultiplier: 1,
      evidence:
        'One reviewed spoken-only request.12s768P at.08/s plus pooled reference excess.02/1000tokens after4096;25%bound ' +
        bound +
        '. Synthetic reservation1.50008USD, not runtime. https://fal.ai/models/minimax/h3-max/reference-to-video'
    }
    const estimate = await app.budgetPricing.estimate(ENDPOINT, request.providerInput, [rule])
    if (estimate.estimatedUsd > 1.5001 || estimate.estimatedUsd > budget.remainingUsd)
      throw Error('Reservation exceeds approved bound')
    save(planPath, {
      sourceSha,
      reference,
      request,
      rule,
      estimateUsd: estimate.estimatedUsd,
      conservativeUsd: bound
    } satisfies Plan)
    console.log(
      JSON.stringify({
        stage,
        planSha256: sha(readFileSync(planPath)),
        estimateUsd: estimate.estimatedUsd
      })
    )
    return
  }
  if (stage !== 'execute') throw Error('Expected prepare|plan|execute')
  if (!approvedSha || sha(readFileSync(planPath)) !== approvedSha)
    throw Error('Exact approved plan SHA required')
  const frozen = read<Plan>(planPath)
  if (
    frozen.sourceSha !== sourceSha ||
    JSON.stringify(frozen.request) !== JSON.stringify(request) ||
    JSON.stringify(frozen.reference) !== JSON.stringify(reference)
  )
    throw Error('Frozen request drift')
  const foreign = db
    .prepare(
      "SELECT id FROM generation_jobs WHERE state NOT IN ('succeeded','failed','cancelled') AND COALESCE(json_extract(provenance_json,'$.normalizedSettings.experimentId'),'')<>?"
    )
    .all(source.experimentId)
  if (foreign.length) throw Error('Unrelated active work')
  const config = productionBudgetConfigSchema.parse(budget),
    backup = resolve(dir, 'budget-before.json')
  let restore = config
  if (existsSync(backup)) {
    restore = productionBudgetConfigSchema.parse(read<unknown>(backup))
    const rules = JSON.stringify(config.pricingRules)
    if (
      config.campaignId !== restore.campaignId ||
      (rules !== JSON.stringify(restore.pricingRules) &&
        rules !== JSON.stringify([...restore.pricingRules, frozen.rule]))
    )
      throw Error('Budget changed outside experiment')
  } else {
    if (config.pricingRules.some((r) => r.endpointId === ENDPOINT))
      throw Error('Unexpected H3 override')
    save(backup, config)
  }
  app.budget.configure({ ...restore, pricingRules: [...restore.pricingRules, frozen.rule] })
  try {
    const matches = db
      .prepare(
        "SELECT id,state,fal_request_id,provenance_json,owner_type,owner_id,endpoint_id,model_family_id FROM generation_jobs WHERE project_id=? AND json_extract(provenance_json,'$.normalizedSettings.experimentId')=?"
      )
      .all<{
        id: string
        state: string
        fal_request_id: string | null
        provenance_json: string
        owner_type: string
        owner_id: string | null
        endpoint_id: string
        model_family_id: string
      }>(source.projectId, source.experimentId)
    if (matches.length > 1) throw Error('Duplicate experiment jobs')
    request.provenance.normalizedSettings.approvedPlanSha = approvedSha
    let id = matches[0]?.id
    if (matches[0]) {
      const old = matches[0],
        prov = JSON.parse(old.provenance_json)
      if (
        prov.normalizedSettings?.approvedPlanSha !== approvedSha ||
        prov.normalizedSettings?.sourceSha !== sourceSha ||
        prov.effectivePrompt !== prompt ||
        old.owner_type !== 'free' ||
        old.owner_id !== null ||
        old.endpoint_id !== ENDPOINT ||
        old.model_family_id !== request.familyId
      )
        throw Error('Recovered job drift')
      if (!['succeeded', 'failed', 'cancelled'].includes(old.state)) {
        if (!old.fal_request_id) throw Error('Unaccepted job requires manual recovery, no rebuy')
        await app.generation.recover(source.projectId)
      }
    }
    if (!id) {
      const intent = resolve(dir, 'intent.json')
      if (existsSync(intent)) throw Error('Intent exists without job; manual recovery only')
      const current = await app.budgetPricing.estimate(
        ENDPOINT,
        request.providerInput,
        app.budget.getSnapshot()!.pricingRules
      )
      if (current.estimatedUsd > 1.5001) throw Error('Live price exceeds1.5001')
      check()
      pin(audio.path, reference.sha256)
      save(intent, { approvedSha, request })
      id = app.generation.submitBatch([request])[0]!.id
      save(resolve(dir, 'admission.json'), { jobId: id, approvedSha })
    }
    while (true) {
      const row = db
        .prepare(
          'SELECT state,error_message,result_asset_id,fal_request_id FROM generation_jobs WHERE id=?'
        )
        .get<{
          state: string
          error_message: string | null
          result_asset_id: string
          fal_request_id: string | null
        }>(id)!
      if (['failed', 'cancelled'].includes(row.state))
        throw Error('Terminal request preserved; no automatic retry: ' + row.error_message)
      if (row.state === 'succeeded') {
        const asset = db
            .prepare('SELECT active_revision_id FROM assets WHERE id=?')
            .get<{ active_revision_id: string }>(row.result_asset_id)!,
          r = revision(asset.active_revision_id),
          result = {
            jobId: id,
            requestId: row.fal_request_id,
            revisionId: r.id,
            sha256: sha(readFileSync(r.path)),
            durationSeconds: r.duration_seconds,
            path: r.path
          }
        const dest = resolve(dir, 'result.json')
        if (existsSync(dest) && JSON.stringify(read(dest)) !== JSON.stringify(result))
          throw Error('Saved result changed')
        save(dest, result)
        copyFileSync(r.path, resolve(dir, 'result.mp4'))
        if (row.fal_request_id)
          await app.budgetPricing.reconcile(app.budget, restore.campaignId, row.fal_request_id)
        save(resolve(dir, 'budget-after.json'), app.budget.getSnapshot())
        return
      }
      await new Promise((r) => setTimeout(r, 1500))
    }
  } finally {
    try {
      await app.generation.shutdown()
    } finally {
      app.budget.configure(restore)
    }
  }
}
