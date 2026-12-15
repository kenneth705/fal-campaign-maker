import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { AppServices } from '../../src/main/services/bootstrap'
import type { MentionDocument } from '../../src/shared/domain/mention-document'
import { appliedSlotPromptDocument } from '../../src/shared/domain/storyboard'
import { planVideoSlots, hashFile, hashVideoRequest } from './video-requests'
import { speakingCharacters } from '../../src/shared/domain/dialogue-text'
import { isWithin, legacySourceManifestSchema, resolveLegacyReference } from './legacy-reference'

export const videoRepairManifestSchema = z
  .object({
    projectId: z.string().uuid(),
    legacySourceManifest: legacySourceManifestSchema.optional(),
    items: z
      .array(
        z
          .object({
            slotId: z.string().uuid(),
            priorActiveVideoRevisionId: z.string().uuid(),
            videoPrompt: z.string().trim().min(1).optional(),
            omitNonSpeakingVoices: z
              .array(
                z
                  .object({
                    characterId: z.string().uuid(),
                    revisionId: z.string().uuid(),
                    reason: z.literal('they have no dialogue line in this clip')
                  })
                  .strict()
              )
              .min(1)
              .optional()
          })
          .strict()
      )
      .min(1)
      .max(2)
  })
  .strict()
const KIND = 'production-video-repair'
type Manifest = z.infer<typeof videoRepairManifestSchema>
function stable(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v)
              .filter(([, x]) => x !== undefined)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, x]) => [k, canonical(x)])
          )
        : v
  return JSON.stringify(canonical(value))
}
function correctedDocument(
  old: MentionDocument,
  oldText: string,
  replacement?: string
): MentionDocument {
  if (replacement === undefined) return old
  const dialogue = (text: string) => text.match(/<d>[\s\S]*?<\/d>/g) ?? []
  if (stable(dialogue(oldText)) !== stable(dialogue(replacement)))
    throw new Error('Corrected video prompt must retain exact inline dialogue segments')
  const mentions = old.nodes.filter((node) => node.type === 'mention')
  return {
    version: 1,
    nodes: [
      { type: 'text', text: replacement },
      ...(mentions.length
        ? [
            { type: 'text' as const, text: '\nVisual references: ' },
            ...mentions.flatMap((mention) => [mention, { type: 'text' as const, text: ' ' }])
          ]
        : [])
    ]
  }
}
function collectTargets(
  app: AppServices,
  projectId: string,
  manifest: Manifest,
  ignoredOperations: string[] = []
) {
  if (manifest.projectId !== projectId)
    throw new Error('Video repair manifest belongs to another project')
  if (new Set(manifest.items.map((item) => item.slotId)).size !== manifest.items.length)
    throw new Error('Duplicate repair slots')
  const budget = app.budget.context(projectId)
  if (!budget) throw new Error('An active shared production budget is required')
  if (app.budget.getSnapshot()?.uncertainCount)
    throw new Error('Reconcile ambiguous charges before video repair')
  const snapshot = app.projectSession.getSnapshot(projectId)
  const draft = app.storyboard.getDraft(projectId)
  if (draft?.status !== 'applied')
    throw new Error('Video repairs require the current applied storyboard')
  const clips = draft.acts.flatMap((act) => act.scenes.flatMap((scene) => scene.clips))
  const { db, projectPath } = app.projectSession.getOpenProjectContext(projectId)
  const normalizeUploads = (raw: string) =>
    (JSON.parse(raw) as Array<{ payloadPath: string; localPath: string }>).map((upload) => {
      if (!isWithin(projectPath, upload.localPath)) {
        if (!manifest.legacySourceManifest)
          throw new Error('Original video upload needs a pinned verified source manifest')
        const evidence = resolveLegacyReference({
          projectId,
          projectPath,
          localPath: upload.localPath,
          manifest: manifest.legacySourceManifest
        })
        const revisions = app.media
          .listAssets(projectId)
          .filter((asset) => asset.asset.projectId === projectId)
          .flatMap((asset) => asset.revisions)
          .filter((revision) => revision.relativePath === evidence.relativePath)
        if (revisions.length !== 1)
          throw new Error('Legacy upload has no unique project-owned revision')
        return {
          payloadPath: upload.payloadPath,
          revisionId: revisions[0]!.id,
          legacyEvidence: evidence
        }
      }
      const revision = db
        .prepare('SELECT id FROM asset_revisions WHERE relative_path=?')
        .get<{ id: string }>(relative(projectPath, upload.localPath))
      if (!revision) throw new Error('Original video upload revision cannot be resolved')
      return { payloadPath: upload.payloadPath, revisionId: revision.id }
    })
  const operations = app.operations.list(projectId)
  const targets = manifest.items.map((item) => {
    const slot = snapshot.clipSlots.find((slot) => slot.id === item.slotId)
    const clip = clips.find((clip) => clip.appliedSlotId === item.slotId)
    if (!slot || !clip)
      throw new Error(`Repair slot is not in the applied storyboard: ${item.slotId}`)
    const prior = db
      .prepare(
        `SELECT t.id AS takeId,t.asset_revision_id AS revisionId,j.id AS jobId,
      j.state,j.model_family_id AS familyId,j.endpoint_id AS endpointId,j.provider_input AS providerInput,j.uploads_json AS uploads
      FROM clip_slots s JOIN clip_takes t ON t.id=s.active_video_take_id
      JOIN generation_jobs j ON j.id=t.generation_job_id WHERE s.id=?`
      )
      .get<{
        takeId: string
        revisionId: string
        jobId: string
        state: string
        familyId: string
        endpointId: string
        providerInput: string
        uploads: string
      }>(item.slotId)
    if (
      !prior ||
      prior.state !== 'succeeded' ||
      prior.revisionId !== item.priorActiveVideoRevisionId
    )
      throw new Error(`Reviewed successful active video is stale or missing: ${item.slotId}`)
    const pending = db
      .prepare(
        `SELECT id FROM generation_jobs WHERE owner_type='clip' AND owner_id=? AND media_kind='video'
      AND (state NOT IN ('succeeded','failed','cancelled') OR error_message LIKE 'Submission outcome unknown%')`
      )
      .get(item.slotId)
    if (pending) throw new Error(`Active or uncertain video submission exists: ${item.slotId}`)
    if (
      operations.some(
        (op) =>
          op.kind === KIND &&
          op.targetId === item.slotId &&
          op.input.campaignId === budget.campaignId &&
          !ignoredOperations.includes(op.id)
      )
    )
      throw new Error(
        `This slot already has a repair in this campaign; inspect saved results: ${item.slotId}`
      )
    const videoPromptDocument = correctedDocument(
      clip.videoPromptDocument,
      clip.videoPrompt,
      item.videoPrompt
    )
    return {
      slotId: slot.id,
      clipId: clip.id,
      title: clip.title,
      priorActiveVideoRevisionId: prior.revisionId,
      priorTakeId: prior.takeId,
      originalVideoPrompt: clip.videoPrompt,
      originalVideoPromptDocument: clip.videoPromptDocument,
      originalEntityTags: clip.entityTags,
      originalDialogue: clip.dialogue,
      ...(item.omitNonSpeakingVoices ? { omitNonSpeakingVoices: item.omitNonSpeakingVoices } : {}),
      videoPromptDocument,
      campaignId: budget.campaignId,
      originalJob: {
        id: prior.jobId,
        familyId: prior.familyId,
        endpointId: prior.endpointId,
        providerInput: JSON.parse(prior.providerInput) as Record<string, unknown>,
        uploads: normalizeUploads(prior.uploads)
      }
    }
  })
  return { snapshot, targets }
}

/** Exact reviewable projected requests: no edits, uploads or admissions. */
export async function planVideoRepairs(app: AppServices, projectId: string, raw: unknown) {
  const manifest = videoRepairManifestSchema.parse(raw)
  const { snapshot, targets } = collectTargets(app, projectId, manifest)
  const slots = targets.map((target) => ({
    ...snapshot.clipSlots.find((slot) => slot.id === target.slotId)!,
    promptDocument: appliedSlotPromptDocument({
      videoPromptDocument: target.videoPromptDocument,
      entityTags: target.originalEntityTags
    })
  }))
  const plan = await planVideoSlots(projectId, app, snapshot, slots)
  await assertEvidence(plan, targets, app, projectId, snapshot)
  const priorVideoFiles = await Promise.all(
    targets.map(async (target) => ({
      revisionId: target.priorActiveVideoRevisionId,
      sha256: await hashFile(
        app.media.getRevisionFile(projectId, target.priorActiveVideoRevisionId).absolutePath
      )
    }))
  )
  // Refuse races during async metadata/file reads before presenting a valid plan.
  if (stable(collectTargets(app, projectId, manifest).targets) !== stable(targets))
    throw new Error('Repair state changed during planning')
  return {
    kind: KIND,
    manifest,
    campaignId: targets[0]!.campaignId,
    targets,
    priorVideoFiles,
    ...plan
  }
}
type RepairPlan = Awaited<ReturnType<typeof planVideoRepairs>>
type VideoPlan = Awaited<ReturnType<typeof planVideoSlots>>
async function assertEvidence(
  plan: VideoPlan,
  targets: ReturnType<typeof collectTargets>['targets'],
  app: AppServices,
  projectId: string,
  snapshot: ReturnType<AppServices['projectSession']['getSnapshot']>
) {
  if (plan.skipped.length || plan.missingFiles.length || plan.requests.length !== targets.length)
    throw new Error('Not every reviewed repair has complete video inputs')
  for (const target of targets) {
    const request = plan.requests.find((request) => request.ownerId === target.slotId)
    const old = target.originalJob
    if (
      !request ||
      request.familyId !== old.familyId ||
      request.endpointId !== old.endpointId ||
      request.providerInput.duration !== old.providerInput.duration
    )
      throw new Error(`Repair must preserve model, endpoint and duration: ${target.slotId}`)
    // Upload fields contain remote URLs in the old persisted input. Compare
    // audio revision identities instead, and all scalar model controls unchanged.
    const audio = (uploads: typeof old.uploads) =>
      uploads
        .filter((upload) => /audio/i.test(upload.payloadPath))
        .map(({ payloadPath, revisionId }) => ({ payloadPath, revisionId }))
    const omissions = target.omitNonSpeakingVoices ?? []
    if (
      new Set(omissions.map((item) => item.revisionId)).size !== omissions.length ||
      new Set(omissions.map((item) => item.characterId)).size !== omissions.length
    )
      throw new Error('Duplicate reviewed voice omissions')
    if (omissions.length) {
      const slot = snapshot.clipSlots.find((slot) => slot.id === target.slotId)!
      const perSlot = await planVideoSlots(projectId, app, snapshot, [
        {
          ...slot,
          promptDocument: appliedSlotPromptDocument({
            videoPromptDocument: target.videoPromptDocument,
            entityTags: target.originalEntityTags
          })
        }
      ])
      if (
        perSlot.requests.length !== 1 ||
        hashVideoRequest(perSlot.requests[0]!) !== hashVideoRequest(request)
      )
        throw new Error('Individual repair builder changed the reviewed request')
      const characters = app.entities.list(projectId, 'character')
      const samples = await app.voices.listCharacterVoiceSamples(projectId)
      const prose = target.videoPromptDocument.nodes
        .map((node) => (node.type === 'text' ? node.text : ''))
        .join('')
      const speakers = speakingCharacters(
        target.originalDialogue,
        prose,
        characters.map(({ entity }) => entity.name),
        { quotedProse: 'reject' }
      )
      for (const omission of omissions) {
        const character = characters.find(
          ({ entity }) => entity.id === omission.characterId
        )?.entity
        const sample = samples.find((sample) => sample.characterId === omission.characterId)
        if (
          !character ||
          !speakers ||
          speakers.has(character.name) ||
          sample?.revisionId !== omission.revisionId ||
          audio(old.uploads).filter((upload) => upload.revisionId === omission.revisionId)
            .length !== 1 ||
          !perSlot.voicesDropped.some(
            (drop) => drop.characterName === character.name && drop.reason === omission.reason
          )
        )
          throw new Error(
            'Reviewed voice omission is not the actual non-speaking character/sample/drop reason'
          )
      }
    }
    const expectedAudio = audio(old.uploads).filter(
      (upload) => !omissions.some((item) => item.revisionId === upload.revisionId)
    )
    if (stable(audio(request.uploads)) !== stable(expectedAudio))
      throw new Error(`Repair voice references changed: ${target.slotId}`)
    const fields = new Set([
      'prompt',
      ...old.uploads.map((u) => u.payloadPath.replace(/\[.*$/, '').split('.')[0]!),
      ...request.uploads.map((u) => u.payloadPath.replace(/\[.*$/, '').split('.')[0]!)
    ])
    const settings = (input: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(input).filter(([key]) => !fields.has(key)))
    if (stable(settings(request.providerInput)) !== stable(settings(old.providerInput)))
      throw new Error(`Repair model settings changed: ${target.slotId}`)
    const bound = plan.costBounds.find((bound) => bound.slotId === target.slotId)
    if (!bound || bound.conservativeUsd === null || bound.conservativeUsd > 1.5)
      throw new Error(`The reviewed $1.50 video reservation does not cover ${target.slotId}`)
  }
  const uploads = new Set(
    plan.requests.flatMap((request) => request.uploads.map((upload) => upload.revisionId))
  )
  if ([...uploads].some((id) => !plan.referenceFiles.some((file) => file.revisionId === id)))
    throw new Error('A video reference checksum is missing')
}
function assertSameEvidence(current: VideoPlan, frozen: VideoPlan) {
  if (
    stable(current.requests.map(hashVideoRequest)) !== stable(frozen.requests.map(hashVideoRequest))
  )
    throw new Error('Video repair requests changed after approval')
  if (stable(current.referenceFiles) !== stable(frozen.referenceFiles))
    throw new Error('Video repair reference bytes changed after approval')
}

export async function runVideoRepairs(
  app: AppServices,
  projectId: string,
  options: { planPath: string; approvedSha256: string; execute: boolean },
  hooks: {
    report: (event: Record<string, unknown>) => void
    waitForJobs: (ids: string[]) => Promise<void>
    stopping?: () => boolean
  }
) {
  const bytes = readFileSync(options.planPath)
  if (
    !/^[a-f0-9]{64}$/i.test(options.approvedSha256) ||
    createHash('sha256').update(bytes).digest('hex') !== options.approvedSha256.toLowerCase()
  )
    throw new Error('Video repair plan file changed or has no reviewed SHA-256')
  const frozen = JSON.parse(bytes.toString('utf8')) as RepairPlan
  if (frozen.kind !== KIND || frozen.projectId !== projectId)
    throw new Error('Not a reviewed repair plan for this project')
  const current = await planVideoRepairs(app, projectId, frozen.manifest)
  if (
    stable(current.targets) !== stable(frozen.targets) ||
    stable(current.priorVideoFiles) !== stable(frozen.priorVideoFiles) ||
    current.campaignId !== frozen.campaignId
  )
    throw new Error('Reviewed video repair state changed after approval')
  assertSameEvidence(current, frozen)
  hooks.report({
    projectId,
    kind: 'video-repair-plan',
    targets: current.targets,
    execute: options.execute
  })
  if (!options.execute) return { jobIds: [], targets: current.targets }
  if (hooks.stopping?.()) throw new Error('Stopped before video repair')
  const { db } = app.projectSession.getOpenProjectContext(projectId)
  const records = db.transaction(() =>
    current.targets.map((target) => {
      const op = app.operations.start(projectId, {
        kind: KIND,
        targetId: target.slotId,
        input: {
          ...target,
          approvedSha256: options.approvedSha256,
          reviewedRequest: current.requests.find((request) => request.ownerId === target.slotId),
          referenceFiles: current.referenceFiles
        }
      })
      app.storyboard.storyboardCommand(projectId, {
        type: 'clip.update',
        clipId: target.clipId,
        patch: { videoPromptDocument: target.videoPromptDocument }
      })
      app.operations.update(projectId, op.id, { status: 'running' })
      return { id: op.id, slotId: target.slotId }
    })
  )
  const jobRows = () =>
    db
      .prepare(
        "SELECT id,owner_id FROM generation_jobs WHERE owner_type='clip' AND media_kind='video'"
      )
      .all<{ id: string; owner_id: string }>()
  const before = new Set(jobRows().map((job) => job.id))
  try {
    const snapshot = app.projectSession.getSnapshot(projectId)
    const actual = await planVideoSlots(
      projectId,
      app,
      snapshot,
      current.targets.map((target) => snapshot.clipSlots.find((slot) => slot.id === target.slotId)!)
    )
    await assertEvidence(actual, current.targets, app, projectId, snapshot)
    assertSameEvidence(actual, current)
    // No await between final active-take/replay/pending/prompt checks and queue admission.
    const after = collectTargets(
      app,
      projectId,
      current.manifest,
      records.map((op) => op.id)
    )
    if (stable(after.snapshot) !== stable(snapshot))
      throw new Error('Project settings or references changed during repair admission')
    for (const target of current.targets) {
      const slot = after.snapshot.clipSlots.find((slot) => slot.id === target.slotId)!
      if (
        stable(slot.promptDocument) !==
        stable(
          appliedSlotPromptDocument({
            videoPromptDocument: target.videoPromptDocument,
            entityTags: target.originalEntityTags
          })
        )
      )
        throw new Error('Applied repair prompt drifted before admission')
      const clip = after.targets.find((entry) => entry.slotId === target.slotId)!
      if (
        stable(clip.originalEntityTags) !== stable(target.originalEntityTags) ||
        clip.originalDialogue !== target.originalDialogue
      )
        throw new Error('Repair tags or dialogue changed before admission')
    }
    if (hooks.stopping?.())
      throw new Error('Stopped before repair admission; saved intent requires review')
    const jobs = app.generation.submitBatch(actual.requests)
    const jobIds = jobs.map((job) => job.id)
    for (const op of records)
      app.operations.update(projectId, op.id, {
        jobIds: jobs.filter((job) => job.ownerId === op.slotId).map((job) => job.id)
      })
    hooks.report({
      projectId,
      kind: 'video-repair-admitted',
      admittedJobIds: jobIds,
      operationIds: records.map((op) => op.id)
    })
    if (jobs.length !== records.length)
      throw new Error('Incomplete repair admission; inspect accepted jobs')
    await hooks.waitForJobs(jobIds)
    for (const op of records) app.operations.update(projectId, op.id, { status: 'completed' })
    return { jobIds, operationIds: records.map((op) => op.id) }
  } catch (error) {
    const accepted = jobRows().filter(
      (job) => !before.has(job.id) && records.some((op) => op.slotId === job.owner_id)
    )
    for (const op of records)
      app.operations.update(projectId, op.id, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        jobIds: accepted.filter((job) => job.owner_id === op.slotId).map((job) => job.id)
      })
    hooks.report({
      projectId,
      kind: 'video-repair-failed',
      admittedJobIds: accepted.map((job) => job.id)
    })
    throw error
  }
}
