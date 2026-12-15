import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { z } from 'zod'
import type { AppServices } from '../../src/main/services/bootstrap'
import { parseEditorDocument } from '../../src/shared/editor/document'
import { PRODUCTION_NARRATION_FAMILY } from './voices'

const KIND = 'production-narration-repair'
const ENDPOINT = 'fal-ai/elevenlabs/tts/eleven-v3'
export const narrationRepairManifestSchema = z
  .object({
    projectId: z.string().uuid(),
    items: z
      .array(
        z
          .object({
            actId: z.string().uuid(),
            priorJobId: z.string().uuid(),
            priorRevisionId: z.string().uuid(),
            originalTextSha256: z.string().regex(/^[a-f0-9]{64}$/),
            correctedText: z.string().trim().min(1)
          })
          .strict()
      )
      .min(1)
      .max(2)
      .refine((items) => new Set(items.map((i) => i.actId)).size === items.length, 'Duplicate act')
  })
  .strict()
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
interface Job {
  id: string
  project_id: string
  state: string
  error_message: string | null
  result_asset_id: string | null
  provenance_json: string
  created_at: string
  endpoint_id: string
  model_family_id: string
}
const settings = (job: Job): Record<string, unknown> =>
  JSON.parse(job.provenance_json).normalizedSettings ?? {}

export async function repairNarrations(
  app: AppServices,
  projectId: string,
  options: { execute: boolean; reviewManifest: string; approvedSha256: string },
  hooks: {
    report: (event: Record<string, unknown>) => void
    waitForJobs: (ids: string[]) => Promise<void>
    stopping?: () => boolean
  }
) {
  const bytes = readFileSync(options.reviewManifest)
  if (hash(bytes) !== options.approvedSha256)
    throw new Error('Narration manifest SHA256 differs from reviewed bytes')
  const manifest = narrationRepairManifestSchema.parse(JSON.parse(bytes.toString('utf8')))
  if (manifest.projectId !== projectId) throw new Error('Foreign narration repair project')
  const { db, projectPath } = app.projectSession.getOpenProjectContext(projectId)
  const jobs = () =>
    db
      .prepare(
        "SELECT * FROM generation_jobs WHERE project_id=? AND media_kind='audio' ORDER BY created_at DESC,rowid DESC"
      )
      .all<Job>(projectId)
  function validate() {
    const budget = app.budget.context(projectId)
    if (!budget) throw new Error('An enabled campaign budget is required')
    const prefs = app.voiceover.getSpeechPreferences(projectId)
    if (
      prefs.narrationFamilyId !== PRODUCTION_NARRATION_FAMILY ||
      prefs.narrator !== 'preset:Rachel'
    )
      throw new Error('Current narration voice must remain reviewed Rachel/ElevenLabs v3')
    const all = jobs(),
      media = app.media.listAssets(projectId),
      operations = app.operations.list(projectId)
    const docs = db
      .prepare("SELECT body FROM editor_documents WHERE project_id=? AND kind='editor-model-v2'")
      .all<{ body: string }>(projectId)
      .map((row) => parseEditorDocument(row.body))
    return manifest.items.map((item) => {
      if (!db.prepare('SELECT id FROM acts WHERE id=? AND project_id=?').get(item.actId, projectId))
        throw new Error('Foreign or missing narration act')
      const session = app.voiceover.getNarrationSession(projectId, item.actId)
      if (!session || hash(session.narration) !== item.originalTextSha256)
        throw new Error('Narration session text hash is stale')
      if (session.narration.trim() === item.correctedText)
        throw new Error('Correction does not change narration')
      const actJobs = all.filter((j) => settings(j).voiceoverActId === item.actId)
      if (
        actJobs.some(
          (j) =>
            !['succeeded', 'failed', 'cancelled'].includes(j.state) ||
            j.error_message?.startsWith('Submission outcome unknown')
        )
      )
        throw new Error('Active or uncertain narration submission exists')
      const prior = actJobs[0]
      if (
        !prior ||
        prior.id !== item.priorJobId ||
        prior.state !== 'succeeded' ||
        prior.project_id !== projectId ||
        prior.endpoint_id !== ENDPOINT ||
        prior.model_family_id !== PRODUCTION_NARRATION_FAMILY
      )
        throw new Error('Reviewed narration job is stale or not successful')
      const provenance = JSON.parse(prior.provenance_json)
      if (
        hash(provenance.effectivePrompt ?? '') !== item.originalTextSha256 ||
        settings(prior).presetVoice !== 'Rachel'
      )
        throw new Error('Original narration job text or voice differs from review')
      const asset = media.find((a) => a.asset.id === prior.result_asset_id)
      const revision = asset?.revisions.find((r) => r.id === item.priorRevisionId)
      if (
        !asset ||
        asset.asset.projectId !== projectId ||
        asset.asset.kind !== 'audio' ||
        asset.asset.activeRevisionId !== item.priorRevisionId ||
        !revision ||
        revision.assetId !== asset.asset.id ||
        !revision.durationSeconds ||
        !revision.mimeType.startsWith('audio/')
      )
        throw new Error('Reviewed active narration audio revision is stale or unusable')
      const file = app.media.getRevisionFile(projectId, revision.id),
        actual = realpathSync(file.absolutePath)
      const rel = relative(realpathSync(projectPath), actual)
      if (
        isAbsolute(rel) ||
        rel === '..' ||
        rel.startsWith(`..${sep}`) ||
        !statSync(actual).isFile() ||
        statSync(actual).size === 0
      )
        throw new Error('Narration file is empty, invalid, or outside this project')
      if (
        docs.some((d) =>
          d.timeline.clips.some(
            (c) =>
              ('source' in c && c.source.revisionId === revision.id) ||
              (c.kind === 'audio' && c.voKey === item.actId)
          )
        )
      )
        throw new Error('Prior narration is already placed; timeline replacement requires review')
      if (
        operations.some(
          (op) =>
            op.kind === KIND &&
            op.targetId === item.actId &&
            op.input.campaignId === budget.campaignId
        )
      )
        throw new Error('This act already has a narration repair in this campaign')
      return {
        ...item,
        campaignId: budget.campaignId,
        originalSession: session,
        originalJob: prior,
        originalRevision: revision,
        originalAudioSha256: hash(readFileSync(actual))
      }
    })
  }
  const targets = validate()
  const requests: Awaited<ReturnType<AppServices['voiceover']['prepareJob']>>[] = []
  for (const target of targets) {
    const request = await app.voiceover.prepareJob({
      projectId,
      actId: target.actId,
      text: target.correctedText,
      familyId: PRODUCTION_NARRATION_FAMILY,
      presetVoice: 'Rachel'
    })
    if (
      request.projectId !== projectId ||
      request.familyId !== PRODUCTION_NARRATION_FAMILY ||
      request.endpointId !== ENDPOINT ||
      request.uploads.length ||
      request.providerInput.voice !== 'Rachel' ||
      request.providerInput.text !== target.correctedText ||
      request.provenance.normalizedSettings?.voiceoverActId !== target.actId
    )
      throw new Error('Prepared request differs from reviewed Rachel/ElevenLabs v3 contract')
    requests.push(request)
  }
  if (JSON.stringify(validate()) !== JSON.stringify(targets))
    throw new Error('Narration repair state changed during preparation')
  hooks.report({
    kind: 'narration-repair-plan',
    projectId,
    targets,
    requests,
    execute: options.execute
  })
  if (!options.execute) return { targets, requests, jobIds: [] }
  if (hooks.stopping?.()) throw new Error('Stopped before narration repair')
  const before = new Set(jobs().map((j) => j.id))
  const records = db.transaction(() => {
    if (JSON.stringify(validate()) !== JSON.stringify(targets))
      throw new Error('Narration repair state changed before mutation')
    return targets.map((target) => {
      const op = app.operations.start(projectId, {
        kind: KIND,
        targetId: target.actId,
        input: {
          ...target,
          manifestSha256: options.approvedSha256,
          reviewedRequest: requests.find(
            (r) => r.provenance.normalizedSettings?.voiceoverActId === target.actId
          )
        }
      })
      app.voiceover.saveNarrationSession(
        projectId,
        target.actId,
        target.originalSession.transcript,
        target.correctedText
      )
      app.operations.update(projectId, op.id, { status: 'running' })
      return { id: op.id, actId: target.actId }
    })
  })
  try {
    const accepted = app.generation.submitBatch(requests)
    const admittedRows = jobs().filter((j) => accepted.some((a) => a.id === j.id))
    for (const op of records)
      app.operations.update(projectId, op.id, {
        jobIds: admittedRows.filter((j) => settings(j).voiceoverActId === op.actId).map((j) => j.id)
      })
    hooks.report({
      kind: 'narration-repair-admitted',
      projectId,
      admittedJobIds: accepted.map((j) => j.id),
      operationIds: records.map((op) => op.id)
    })
    if (accepted.length !== requests.length)
      throw new Error('Incomplete narration repair admission')
    await hooks.waitForJobs(accepted.map((j) => j.id))
    for (const op of records) app.operations.update(projectId, op.id, { status: 'completed' })
    return { jobIds: accepted.map((j) => j.id), operationIds: records.map((op) => op.id) }
  } catch (error) {
    const accepted = jobs().filter(
      (j) => !before.has(j.id) && records.some((op) => settings(j).voiceoverActId === op.actId)
    )
    for (const op of records)
      app.operations.update(projectId, op.id, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        jobIds: accepted.filter((j) => settings(j).voiceoverActId === op.actId).map((j) => j.id)
      })
    hooks.report({
      kind: 'narration-repair-failed',
      projectId,
      admittedJobIds: accepted.map((j) => j.id)
    })
    throw error
  }
}
