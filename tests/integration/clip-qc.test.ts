import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '@main/db/driver'
import type { CompletionEvent } from '@main/generation/queue'
import { emitIpcEvent } from '@main/ipc/register'
import { bootstrapApp, type AppServices } from '@main/services/bootstrap'
import type { JudgeImageInput } from '@main/services/image-judge'
import { StoryboardLlm } from '@main/services/storyboard/llm'
import { ensureWorkspaceDirs, resolveWorkspacePaths } from '@main/services/workspace'
import type { ImageJudgement } from '@shared/domain/image-judgement'

vi.mock('@main/ipc/register', () => ({ emitIpcEvent: vi.fn() }))

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(value),
  decryptString: (value: Buffer) => value.toString()
}

describe('Clip VLM QC durable completion and regeneration', () => {
  let root: string
  let app: AppServices
  let db: Database
  let projectId: string
  let slotId: string
  let clipId: string
  let draftSceneId: string
  let familyId: string
  let endpointId: string
  let judge: ReturnType<typeof vi.spyOn<AppServices['imageJudge'], 'judgeImage'>>
  let rewrite: ReturnType<typeof vi.spyOn<StoryboardLlm, 'submitAndWait'>>

  beforeEach(async () => {
    vi.stubEnv('FAL_FAKE', '1')
    rewrite = vi.spyOn(StoryboardLlm.prototype, 'submitAndWait').mockResolvedValue({
      output: JSON.stringify({ prompt: 'Mara looks up beside the fixed desk and two monitors.' }),
      usage: { inputTokens: 100, outputTokens: 30 },
      truncated: false
    })
    root = mkdtempSync(join(tmpdir(), 'falmm-clip-qc-'))
    ensureWorkspaceDirs(resolveWorkspacePaths({ isPackaged: false, repoRoot: root }))
    app = bootstrapApp({
      isPackaged: false,
      repoRoot: root,
      fixturesDir: resolve(process.cwd(), 'resources/catalog-seed'),
      safeStorage
    })
    projectId = app.projects.create('Clip QC').id
    app.projects.open(projectId)
    app.projectSession.open(projectId)
    await app.generation.suspendAndDrain(projectId)
    db = app.projectSession.getOpenProjectContext(projectId).db
    const actId = randomUUID()
    const sceneId = randomUUID()
    slotId = randomUUID()
    app.projectSession.execute(projectId, { type: 'act.create', actId, name: 'Act' })
    app.projectSession.execute(projectId, { type: 'scene.create', sceneId, actId, name: 'Room' })
    app.projectSession.execute(projectId, { type: 'slot.create', slotId, sceneId, name: 'Look up' })
    db.prepare('UPDATE clip_slots SET prompt_document=? WHERE id=?').run(
      JSON.stringify({
        version: 1,
        nodes: [{ type: 'text', text: 'Mara looks up in the office.' }]
      }),
      slotId
    )
    const family = app.catalog.listFamilies().find((value) => value.key === 'minimax-h3')!
    familyId = family.id
    endpointId = family.endpoints.find((value) => value.capability === 'text-to-video')!.endpointId
    const now = new Date().toISOString()
    const draftId = randomUUID()
    const draftActId = randomUUID()
    draftSceneId = randomUUID()
    clipId = randomUUID()
    db.prepare(
      `INSERT INTO storyboard_drafts
      (id,project_id,status,source_story,model_id,created_at,updated_at)
      VALUES (?,?,'applied','Story','test/model',?,?)`
    ).run(draftId, projectId, now, now)
    db.prepare(
      `INSERT INTO storyboard_acts
      (id,draft_id,title,summary,order_key,applied_act_id) VALUES (?,?,'Act','','U',?)`
    ).run(draftActId, draftId, actId)
    db.prepare(
      `INSERT INTO storyboard_scenes
      (id,act_id,title,description,order_key,applied_scene_id) VALUES (?,?,'Office','Fixed office','U',?)`
    ).run(draftSceneId, draftActId, sceneId)
    db.prepare(
      `INSERT INTO storyboard_clips
      (id,scene_id,order_key,title,video_prompt,image_prompt,image_role,duration_seconds,
       entity_tags,edited,image_status,applied_slot_id,created_at,updated_at)
      VALUES (?,?,'U','Look up','Mara looks up in the office.','Mara in the office.','reference',5,
       '[]',0,'none',?,?,?)`
    ).run(clipId, draftSceneId, slotId, now, now)
    vi.spyOn(app.media, 'extractFrame').mockImplementation(async () => {
      const revisionId = seedRevision('image')
      return { asset: { id: revisionId }, revision: { id: revisionId } } as never
    })
    judge = vi
      .spyOn(app.imageJudge, 'judgeImage')
      .mockImplementation(async (_project, input) => judgement(input, 9))
    // Identity has its own independent suite; recover below still exercises the real composed handler.
    vi.spyOn(app.identityQc, 'onGenerationCompletion').mockImplementation(() => undefined)
  })

  afterEach(async () => {
    if (app) {
      await app.work.drainProject(projectId)
      await app.generation.suspendAndDrain(projectId)
      app.projectSession.close()
      app.db.close()
    }
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    if (root) rmSync(root, { recursive: true, force: true })
  })

  function seedRevision(kind: 'image' | 'video' | 'audio'): string {
    const id = randomUUID()
    const assetId = randomUUID()
    const now = new Date().toISOString()
    const relativePath = `temp/${id}.${kind === 'video' ? 'mp4' : kind === 'audio' ? 'wav' : 'png'}`
    writeFileSync(join(app.projects.getPath(projectId), relativePath), 'fixture')
    db.prepare(
      `INSERT INTO assets (id,project_id,kind,display_name,origin,created_at,updated_at)
      VALUES (?,?,?,'QC fixture','imported',?,?)`
    ).run(assetId, projectId, kind, now, now)
    db.prepare(
      `INSERT INTO asset_revisions
      (id,asset_id,version,relative_path,mime_type,checksum,byte_size,duration_seconds,created_at)
      VALUES (?,?,1,?,?,?,7,?,?)`
    ).run(
      id,
      assetId,
      relativePath,
      kind === 'video' ? 'video/mp4' : kind === 'audio' ? 'audio/wav' : 'image/png',
      id,
      kind === 'video' ? 10 : null,
      now
    )
    db.prepare('UPDATE assets SET active_revision_id=? WHERE id=?').run(id, assetId)
    return id
  }

  function seedVideo(options: { lineageId?: string; attempt?: number; state?: string } = {}) {
    const revisionId = seedRevision('video')
    const jobId = randomUUID()
    const provenance = {
      promptLayers: [],
      effectivePrompt: 'Mara looks up in the office.',
      referenceRevisionIds: [],
      normalizedSettings: options.lineageId
        ? { clipQc: { lineageId: options.lineageId, attempt: options.attempt ?? 0 } }
        : {}
    }
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO generation_jobs
      (id,project_id,owner_type,owner_id,state,model_family_id,endpoint_id,
       endpoint_schema_fingerprint,provider_input,provenance_json,capability,created_at,updated_at)
      VALUES (?,?,'clip',?,?,?,?,'test','{}',?,'text-to-video',?,?)`
    ).run(
      jobId,
      projectId,
      slotId,
      options.state ?? 'succeeded',
      familyId,
      endpointId,
      JSON.stringify(provenance),
      now,
      now
    )
    const take = app.projectSession.attachVideoTake(projectId, slotId, revisionId)
    db.prepare('UPDATE clip_takes SET generation_job_id=? WHERE id=?').run(jobId, take.id)
    const event: CompletionEvent = {
      projectId,
      ownerType: 'clip',
      ownerId: slotId,
      jobId,
      batchId: null,
      state: 'succeeded',
      capability: 'text-to-video',
      familyId,
      provenance,
      providerOutputMetadata: {},
      resultAssetId: null
    }
    return { event, take, revisionId }
  }

  function judgement(input: JudgeImageInput, score: number | null): ImageJudgement {
    const result: ImageJudgement = {
      id: randomUUID(),
      candidateRevisionId: input.candidateRevisionId,
      rubricKind: input.rubricKind,
      status: score === null ? 'error' : 'judged',
      verdict: score === null ? null : score >= 7 ? 'pass' : 'fail',
      score,
      issues: score !== null && score < 7 ? ['The desk rotated and the monitor vanished.'] : [],
      critique:
        score !== null && score < 7 ? 'Restore desk orientation and the second monitor.' : null,
      referenceRevisionIds: input.referenceRevisionIds,
      brief: input.brief,
      judgeModel: 'fixture/judge',
      promptVersion: randomUUID(),
      errorMessage: score === null ? 'Judge unavailable' : null,
      createdAt: new Date().toISOString()
    }
    db.prepare(
      `INSERT INTO image_judgements
      (id,candidate_revision_id,rubric_kind,status,verdict,score,issues_json,critique,
       reference_revision_ids_json,brief,judge_model,prompt_version,error_message,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      result.id,
      result.candidateRevisionId,
      result.rubricKind,
      result.status,
      result.verdict,
      result.score,
      JSON.stringify(result.issues),
      result.critique,
      JSON.stringify(result.referenceRevisionIds),
      result.brief,
      result.judgeModel,
      result.promptVersion,
      result.errorMessage,
      result.createdAt
    )
    return result
  }

  function seedCompletedSetup() {
    const revisionId = seedRevision('image')
    const cardId = randomUUID()
    const setupId = randomUUID()
    const now = new Date().toISOString()
    const event = seedVideo().event
    db.prepare(
      `INSERT INTO scene_cards (id,scene_id,status,model_id,created_at,updated_at)
      VALUES (?,?,'approved','fixture',?,?)`
    ).run(cardId, draftSceneId, now, now)
    db.prepare(
      `INSERT INTO scene_setups
      (id,card_id,code,name,kind,framing,eyeline,still_prompt,still_status,still_asset_revision_id,
       order_key,created_at,updated_at)
      VALUES (?,?,'S1','Master','master','wide','forward','Fixed office','ready',?,'U',?,?)`
    ).run(setupId, cardId, revisionId, now, now)
    db.prepare(
      "UPDATE generation_jobs SET owner_type='scene-setup',owner_id=?,media_kind='image' WHERE id=?"
    ).run(setupId, event.jobId)
    db.prepare(
      `INSERT INTO scene_setup_attempts (id,setup_id,asset_revision_id,generation_job_id,created_at)
      VALUES (?,?,?,?,?)`
    ).run(randomUUID(), setupId, revisionId, event.jobId, now)
    return { setupId, revisionId }
  }

  it('turns an interrupted judging claim into a durable error without spending on recovery', async () => {
    const { take, revisionId } = seedVideo()
    const id = randomUUID()
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO clip_qc_results
      (id,lineage_id,target_kind,clip_slot_id,take_id,candidate_revision_id,status,created_at,updated_at)
      VALUES (?,?,'take',?,?,?,'judging',?,?)`
    ).run(id, id, slotId, take.id, revisionId, now, now)
    app.clipQc.recoverProject(projectId)
    app.clipQc.recoverProject(projectId)
    await app.work.drainProject(projectId)
    expect(app.clipQc.listResults(projectId, {})).toHaveLength(1)
    expect(app.clipQc.listResults(projectId, {})[0]).toMatchObject({
      status: 'judge-error',
      errorMessage: expect.stringContaining('interrupted')
    })
    expect(judge).not.toHaveBeenCalled()
  })

  it('recovers the saved setup failure after the completion CAS once without another judge call', async () => {
    const { setupId, revisionId } = seedCompletedSetup()
    judgement(
      {
        candidateRevisionId: revisionId,
        brief: 'Fixed office',
        referenceRevisionIds: [],
        rubricKind: 'setup-still'
      },
      3
    )
    const generate = vi
      .spyOn(app.storyboard, 'generateSetupStill')
      .mockReturnValue({ id: randomUUID() } as never)
    app.clipQc.recoverProject(projectId)
    await app.work.drainProject(projectId)
    app.clipQc.recoverProject(projectId)
    await app.work.drainProject(projectId)
    expect(generate).toHaveBeenCalledOnce()
    expect(judge).not.toHaveBeenCalled()
    expect(
      app.clipQc.listResults(projectId, {}).filter((row) => row.setupId === setupId)
    ).toHaveLength(1)
  })

  it('records the setup completion gap with no saved judgement as an explicit no-spend hold', async () => {
    const { setupId } = seedCompletedSetup()
    const generate = vi.spyOn(app.storyboard, 'generateSetupStill')
    app.clipQc.recoverProject(projectId)
    app.clipQc.recoverProject(projectId)
    await app.work.drainProject(projectId)
    expect(app.clipQc.listResults(projectId, {})).toHaveLength(1)
    expect(app.clipQc.listResults(projectId, {})[0]).toMatchObject({
      setupId,
      status: 'judge-error',
      errorMessage: expect.stringContaining('interrupted')
    })
    expect(judge).not.toHaveBeenCalled()
    expect(generate).not.toHaveBeenCalled()
  })

  it('routes forced manual review of a stamped still through setup QC without restamping', async () => {
    const { setupId, revisionId } = seedCompletedSetup()
    const now = new Date().toISOString()
    const { card_id: cardId } = db
      .prepare('SELECT card_id FROM scene_setups WHERE id=?')
      .get<{ card_id: string }>(setupId)!
    db.prepare('UPDATE scene_setups SET approved_revision_id=? WHERE id=?').run(revisionId, setupId)
    db.prepare('UPDATE storyboard_clips SET image_asset_revision_id=? WHERE id=?').run(
      revisionId,
      clipId
    )
    db.prepare(
      `INSERT INTO scene_ledger_rows
      (id,card_id,clip_id,setup_id,blocking,state_axis,delta_prompt,created_at,updated_at)
      VALUES (?,?,?,?,'{}','calm','Mara looks up.',?,?)`
    ).run(randomUUID(), cardId, clipId, setupId, now, now)
    app.clipQc.setPreferences(projectId, { autoJudgeStills: false, autoRegen: true })
    judge.mockImplementation(async (_project, input) => judgement(input, 3))
    const generate = vi.spyOn(app.storyboard, 'generateSetupStill')
    expect(
      app.clipQc.runManual(projectId, {
        clipIds: [clipId],
        targets: ['still'],
        force: true,
        regen: false
      })
    ).toEqual({ queued: 1 })
    await app.work.drainProject(projectId)
    expect(judge).toHaveBeenCalledWith(
      projectId,
      expect.objectContaining({
        force: true,
        candidateRevisionId: revisionId
      })
    )
    expect(app.clipQc.listResults(projectId, {})).toHaveLength(1)
    expect(app.clipQc.listResults(projectId, {})[0]).toMatchObject({
      targetKind: 'setup-still',
      setupId,
      status: 'failed'
    })
    expect(generate).not.toHaveBeenCalled()
    expect(
      db.prepare('SELECT image_asset_revision_id FROM storyboard_clips WHERE id=?').get(clipId)
    ).toEqual({ image_asset_revision_id: revisionId })
    expect(
      db.prepare('SELECT approved_revision_id FROM scene_setups WHERE id=?').get(setupId)
    ).toEqual({ approved_revision_id: revisionId })
  })

  it('blocks clip-still regeneration if the image becomes an approved stamp during judging', async () => {
    const { setupId, revisionId } = seedCompletedSetup()
    db.prepare('UPDATE storyboard_clips SET image_asset_revision_id=? WHERE id=?').run(
      revisionId,
      clipId
    )
    const { card_id: cardId } = db
      .prepare('SELECT card_id FROM scene_setups WHERE id=?')
      .get<{ card_id: string }>(setupId)!
    judge.mockImplementation(async (_project, input) => {
      const now = new Date().toISOString()
      db.prepare('UPDATE scene_setups SET approved_revision_id=? WHERE id=?').run(
        revisionId,
        setupId
      )
      db.prepare(
        `INSERT INTO scene_ledger_rows (id,card_id,clip_id,setup_id,blocking,state_axis,delta_prompt,created_at,updated_at)
        VALUES (?,?,?,?,'{}','','',?,?)`
      ).run(randomUUID(), cardId, clipId, setupId, now, now)
      return judgement(input, 3)
    })
    const generate = vi.spyOn(app.storyboard, 'generateImages')
    app.clipQc.onClipStillCompletion({
      ...seedVideo().event,
      ownerType: 'storyboard-clip',
      ownerId: clipId
    })
    await app.work.drainProject(projectId)
    expect(app.clipQc.listResults(projectId, {})[0]).toMatchObject({
      status: 'regen-blocked',
      errorMessage: expect.stringContaining('approved setup stamp')
    })
    expect(generate).not.toHaveBeenCalled()
    expect(
      db.prepare('SELECT image_asset_revision_id FROM storyboard_clips WHERE id=?').get(clipId)
    ).toEqual({ image_asset_revision_id: revisionId })
  })

  it('replays the original generated still even if its asset acquired a later revision', async () => {
    const revisionId = seedRevision('image')
    const { asset_id: assetId } = db
      .prepare('SELECT asset_id FROM asset_revisions WHERE id=?')
      .get<{ asset_id: string }>(revisionId)!
    db.prepare('UPDATE storyboard_clips SET image_asset_revision_id=? WHERE id=?').run(
      revisionId,
      clipId
    )
    const event = {
      ...seedVideo().event,
      ownerType: 'storyboard-clip',
      ownerId: clipId,
      resultAssetId: assetId
    }
    app.clipQc.onClipStillCompletion(event)
    await app.work.drainProject(projectId)
    const next = randomUUID()
    db.prepare(
      `INSERT INTO asset_revisions (id,asset_id,version,relative_path,mime_type,checksum,byte_size,created_at)
      SELECT ?,asset_id,2,relative_path,mime_type,checksum,byte_size,created_at FROM asset_revisions WHERE id=?`
    ).run(next, revisionId)
    db.prepare('UPDATE assets SET active_revision_id=? WHERE id=?').run(next, assetId)
    db.prepare('UPDATE storyboard_clips SET image_asset_revision_id=? WHERE id=?').run(next, clipId)
    app.clipQc.onClipStillCompletion(event)
    await app.work.drainProject(projectId)
    expect(judge).toHaveBeenCalledOnce()
    expect(app.clipQc.listResults(projectId, {})).toHaveLength(1)
    expect(app.clipQc.listResults(projectId, {})[0]).toMatchObject({
      candidateRevisionId: revisionId
    })
  })

  it('rebuilds a video retry with critique and lineage while preserving the source document and take', async () => {
    judge.mockImplementation(async (_project, input) => judgement(input, 4))
    const source = db.prepare('SELECT prompt_document FROM clip_slots WHERE id=?').get(slotId)
    const { event, take } = seedVideo()
    app.clipQc.onClipVideoCompletion(event)
    await app.work.drainProject(projectId)
    const [result] = app.clipQc.listResults(projectId, { clipSlotIds: [slotId] })
    expect(result).toMatchObject({ status: 'regenerating', takeId: take.id, attempt: 0 })
    const regen = db
      .prepare('SELECT provider_input,provenance_json FROM generation_jobs WHERE id=?')
      .get<{ provider_input: string; provenance_json: string }>(result!.regenJobId)
    expect(JSON.parse(regen!.provider_input).prompt).toContain('The desk rotated')
    expect(JSON.parse(regen!.provider_input).prompt).toContain('Restore desk orientation')
    expect(rewrite).not.toHaveBeenCalled()
    expect(JSON.parse(regen!.provenance_json).normalizedSettings.clipQc).toEqual({
      lineageId: result!.lineageId,
      attempt: 1
    })
    expect(
      JSON.parse(regen!.provenance_json).normalizedSettings.dialoguePerformance
    ).toBeUndefined()
    expect(db.prepare('SELECT prompt_document FROM clip_slots WHERE id=?').get(slotId)).toEqual(
      source
    )
    expect(db.prepare('SELECT id FROM clip_takes').all()).toHaveLength(1)
    expect(app.operations.list(projectId).some((operation) => operation.kind === 'clip-qc')).toBe(
      true
    )
    expect(judge.mock.calls[0]![1].candidateFrames).toHaveLength(3)
    expect(app.media.extractFrame).toHaveBeenNthCalledWith(
      1,
      projectId,
      expect.any(String),
      1,
      expect.objectContaining({ kind: 'clip-qc-frame', takeId: take.id, sampleSeconds: 1 })
    )
  })

  it('rewrites the second video retry with every lineage critique and preserves mention references', async () => {
    const mara = app.entities.create(projectId, 'character', 'Mara', 'A courier.').entity
    const view = app.entities.addView(projectId, mara.id, 'Profile')
    const referenceId = seedRevision('image')
    db.prepare('UPDATE entity_views SET active_revision_id=? WHERE id=?').run(referenceId, view.id)
    const document = {
      version: 1,
      nodes: [
        { type: 'mention', entityType: 'character', entityId: mara.id, viewId: view.id },
        { type: 'text', text: ' looks up in the office.' }
      ]
    }
    db.prepare('UPDATE clip_slots SET prompt_document=? WHERE id=?').run(
      JSON.stringify(document),
      slotId
    )
    endpointId = app.catalog
      .listFamilies()
      .find((family) => family.id === familyId)!
      .endpoints.find((endpoint) => endpoint.capability === 'reference-to-video')!.endpointId
    judge.mockImplementation(async (_project, input) => judgement(input, 4))
    app.clipQc.setPreferences(projectId, { autoRegen: false })
    app.clipQc.onClipVideoCompletion(seedVideo().event)
    await app.work.drainProject(projectId)
    const original = app.clipQc.listResults(projectId, {})[0]!
    const firstCritique = 'Keep the original blue jacket and fixed camera.'
    db.prepare('UPDATE clip_qc_results SET critique=? WHERE id=?').run(firstCritique, original.id)
    app.clipQc.setPreferences(projectId, { autoRegen: true })
    const rewritten = '@Mara in her blue jacket looks up beside the fixed desk and two monitors.'
    rewrite.mockResolvedValue({
      output: JSON.stringify({ prompt: rewritten }),
      usage: { inputTokens: 150, outputTokens: 40 },
      truncated: false
    })
    const { event, take } = seedVideo({ lineageId: original.lineageId, attempt: 1 })
    db.prepare("UPDATE generation_jobs SET capability='reference-to-video' WHERE id=?").run(
      event.jobId
    )
    app.clipQc.onClipVideoCompletion(event)
    await app.work.drainProject(projectId)
    const retry = app.clipQc.listResults(projectId, {}).find((row) => row.takeId === take.id)!
    expect(retry.status, retry.errorMessage ?? undefined).toBe('regenerating')
    expect(rewrite).toHaveBeenCalledOnce()
    const userPrompt = rewrite.mock.calls[0]![2]
    expect(userPrompt).toContain('@Mara looks up in the office.')
    expect(userPrompt).toContain(firstCritique)
    expect(userPrompt).toContain('Restore desk orientation')
    expect(userPrompt.indexOf(firstCritique)).toBeLessThan(
      userPrompt.indexOf('Restore desk orientation')
    )
    const job = {
      provenance: JSON.parse(
        db
          .prepare('SELECT provenance_json FROM generation_jobs WHERE id=?')
          .get<{ provenance_json: string }>(retry.regenJobId)!.provenance_json
      )
    }
    expect(job.provenance.effectivePrompt).toContain(
      'looks up beside the fixed desk and two monitors'
    )
    expect(job.provenance.effectivePrompt).not.toContain('FAILED QC REVIEW')
    expect(job.provenance.referenceRevisionIds).toContain(referenceId)
    expect(job.provenance.normalizedSettings.clipQc).toEqual({
      lineageId: original.lineageId,
      attempt: 2,
      rewrittenPrompt: true
    })
    expect(
      app.operations
        .list(projectId)
        .some((operation) => operation.result?.rewrittenPrompt === rewritten)
    ).toBe(true)
    expect(emitIpcEvent).toHaveBeenCalledWith(
      'clipQcEvent',
      expect.objectContaining({
        lineageId: original.lineageId,
        phase: 'regenerating',
        rewritten: true
      })
    )
    expect(
      app.projectSession.getSnapshot(projectId).clipSlots.find((slot) => slot.id === slotId)!
        .promptDocument
    ).toEqual(document)
  })

  it('reuses the original dialogue performance and measured timing for a video retry without TTS', async () => {
    judge.mockImplementation(async (_project, input) => judgement(input, 4))
    endpointId = app.catalog
      .listFamilies()
      .find((family) => family.id === familyId)!
      .endpoints.find((endpoint) => endpoint.capability === 'reference-to-video')!.endpointId
    const performanceRevisionId = seedRevision('audio')
    const timing = {
      durationSeconds: 6,
      leadingSeconds: 0.25,
      trailingSeconds: 1.25,
      intervals: [
        { speaker: 'MARA', text: 'Open the door.', startSeconds: 0.25, endSeconds: 1.45 },
        { speaker: 'ROB', text: 'I will be right there.', startSeconds: 2.05, endSeconds: 4.75 }
      ]
    }
    db.prepare('UPDATE asset_revisions SET provenance=?,duration_seconds=? WHERE id=?').run(
      JSON.stringify({
        jobId: `dialogue-performance-${clipId}-fixture`,
        kind: 'dialogue-performance',
        clipId,
        timing,
        sourceRevisionIds: [],
        lines: []
      }),
      timing.durationSeconds,
      performanceRevisionId
    )
    const { event } = seedVideo()
    const stamp = { revisionId: performanceRevisionId, durationSeconds: timing.durationSeconds }
    db.prepare(
      "UPDATE generation_jobs SET provenance_json=?,capability='reference-to-video' WHERE id=?"
    ).run(
      JSON.stringify({
        ...event.provenance,
        normalizedSettings: { dialoguePerformance: stamp }
      }),
      event.jobId
    )
    const tts = vi.spyOn(app.voiceover, 'buildTtsRequest')
    app.clipQc.onClipVideoCompletion(event)
    await app.work.drainProject(projectId)
    const result = app.clipQc.listResults(projectId, { clipSlotIds: [slotId] })[0]!
    expect(result.status).toBe('regenerating')
    const regen = db
      .prepare('SELECT provider_input,provenance_json,uploads_json FROM generation_jobs WHERE id=?')
      .get<{ provider_input: string; provenance_json: string; uploads_json: string }>(
        result.regenJobId
      )!
    expect(JSON.parse(regen.provenance_json).normalizedSettings.dialoguePerformance).toEqual(stamp)
    expect(JSON.parse(regen.provenance_json).referenceRevisionIds).toContain(performanceRevisionId)
    expect(JSON.parse(regen.provider_input).prompt).toContain('fully_copy')
    expect(JSON.parse(regen.provider_input).prompt).toContain('From 0.250 to 1.450 seconds MARA')
    expect(JSON.parse(regen.provider_input).prompt).toContain('From 2.050 to 4.750 seconds ROB')
    expect(JSON.parse(regen.provider_input).prompt).toContain('Restore desk orientation')
    expect(JSON.parse(regen.uploads_json)).toEqual([
      {
        payloadPath: 'reference_audio_urls[]',
        localPath: app.media.getRevisionFile(projectId, performanceRevisionId).absolutePath
      }
    ])
    expect(tts).not.toHaveBeenCalled()
    expect(
      db.prepare("SELECT id FROM generation_jobs WHERE capability='text-to-speech'").all()
    ).toHaveLength(0)
  })

  it('claims a double completion only once, including persisted recovery replay', async () => {
    const { event } = seedVideo()
    app.clipQc.onClipVideoCompletion({ ...event, state: 'ingesting-result' })
    app.clipQc.onClipVideoCompletion(event)
    app.clipQc.onClipVideoCompletion(event)
    await app.work.drainProject(projectId)
    await app.generation.recover(projectId)
    await app.work.drainProject(projectId)
    expect(judge).toHaveBeenCalledTimes(1)
    expect(app.clipQc.listResults(projectId, {})).toHaveLength(1)
  })

  it('honors disabled automatic preferences before claiming or judging either media kind', async () => {
    app.clipQc.setPreferences(projectId, {
      autoJudgeVideos: false,
      autoJudgeStills: false,
      autoRegen: true,
      maxRegens: 2
    })
    const { event } = seedVideo()
    const stillId = seedRevision('image')
    db.prepare('UPDATE storyboard_clips SET image_asset_revision_id=? WHERE id=?').run(
      stillId,
      clipId
    )
    app.clipQc.onClipVideoCompletion(event)
    app.clipQc.onClipStillCompletion({ ...event, ownerType: 'storyboard-clip', ownerId: clipId })
    await app.work.drainProject(projectId)
    expect(judge).not.toHaveBeenCalled()
    expect(app.clipQc.listResults(projectId, {})).toEqual([])
  })

  it('records judge error without submitting a regeneration', async () => {
    judge.mockImplementation(async (_project, input) => judgement(input, null))
    const submit = vi.spyOn(app.generation, 'submit')
    app.clipQc.onClipVideoCompletion(seedVideo().event)
    await app.work.drainProject(projectId)
    expect(app.clipQc.listResults(projectId, {})[0]).toMatchObject({ status: 'judge-error' })
    expect(judge).toHaveBeenCalledOnce()
    expect(submit).not.toHaveBeenCalled()
  })

  it('manually judges with force and regenerates independently of automatic kill switches', async () => {
    app.clipQc.setPreferences(projectId, {
      autoJudgeVideos: false,
      autoJudgeStills: false,
      autoRegen: false,
      maxRegens: 2
    })
    judge.mockImplementation(async (_project, input) => judgement(input, 4))
    seedVideo()
    db.prepare('UPDATE clip_slots SET settings_override=? WHERE id=?').run(
      JSON.stringify({ videoModelFamilyId: randomUUID() }),
      slotId
    )
    expect(
      app.clipQc.runManual(projectId, {
        clipIds: [clipId],
        targets: ['video'],
        force: true,
        regen: true
      })
    ).toEqual({ queued: 1 })
    await app.work.drainProject(projectId)
    expect(judge).toHaveBeenCalledWith(projectId, expect.objectContaining({ force: true }))
    expect(app.clipQc.listResults(projectId, {})[0]).toMatchObject({ status: 'regenerating' })
    const regenerated = app.clipQc.listResults(projectId, {})[0]!
    expect(app.generation.get(projectId, regenerated.regenJobId!).familyId).toBe(familyId)
    expect(app.operations.list(projectId)[0]!.input).toMatchObject({
      manual: true,
      force: true,
      regen: true
    })
  })

  it('counts failed retry jobs against the lineage cap when manually retrying the original candidate', async () => {
    judge.mockImplementation(async (_project, input) => judgement(input, 3))
    app.clipQc.onClipVideoCompletion(seedVideo().event)
    await app.work.drainProject(projectId)
    expect(rewrite).not.toHaveBeenCalled()
    for (let attempt = 1; attempt <= 2; attempt++) {
      const row = app.clipQc.listResults(projectId, {})[0]!
      expect(row.status).toBe('regenerating')
      db.prepare(
        "UPDATE generation_jobs SET state='failed',error_message='Provider failed' WHERE id=?"
      ).run(row.regenJobId)
      app.clipQc.onGenerationEvent({
        projectId,
        job: app.generation.get(projectId, row.regenJobId!)
      })
      expect(
        app.clipQc.runManual(projectId, {
          clipIds: [clipId],
          targets: ['video'],
          regen: true,
          force: true
        })
      ).toEqual({ queued: 1 })
      await app.work.drainProject(projectId)
      if (attempt === 1) {
        expect(rewrite).toHaveBeenCalledOnce()
        const retried = app.clipQc.listResults(projectId, {})[0]!
        const job = {
          provenance: JSON.parse(
            db
              .prepare('SELECT provenance_json FROM generation_jobs WHERE id=?')
              .get<{ provenance_json: string }>(retried.regenJobId)!.provenance_json
          )
        }
        expect(job.provenance.normalizedSettings.clipQc).toMatchObject({
          attempt: 2,
          rewrittenPrompt: true
        })
        expect(job.provenance.effectivePrompt).not.toContain('FAILED QC REVIEW')
      }
    }
    expect(app.clipQc.listResults(projectId, {})[0]).toMatchObject({ status: 'exhausted' })
    expect(db.prepare('SELECT id FROM generation_jobs').all()).toHaveLength(3)
  })

  it('regenerates an unstamped still with critique and stamped lineage using the image queue', async () => {
    judge.mockImplementation(async (_project, input) => judgement(input, 3))
    const stillId = seedRevision('image')
    const imageFamily = app.catalog
      .listFamilies()
      .find((family) => family.mediaType === 'image' && family.enabled)!
    db.prepare(
      "UPDATE storyboard_clips SET image_asset_revision_id=?,image_status='ready' WHERE id=?"
    ).run(stillId, clipId)
    const event = seedVideo().event
    app.clipQc.onClipStillCompletion({
      ...event,
      ownerType: 'storyboard-clip',
      ownerId: clipId,
      familyId: imageFamily.id
    })
    await app.work.drainProject(projectId)
    const result = app.clipQc.listResults(projectId, {})[0]!
    expect(result).toMatchObject({ targetKind: 'clip-still', status: 'regenerating', attempt: 0 })
    const job = db
      .prepare('SELECT provider_input,provenance_json FROM generation_jobs WHERE id=?')
      .get<{ provider_input: string; provenance_json: string }>(result.regenJobId)
    expect(JSON.parse(job!.provider_input).prompt).toContain('The desk rotated')
    expect(JSON.parse(job!.provenance_json).normalizedSettings.clipQc).toEqual({
      lineageId: result.lineageId,
      attempt: 1
    })
    expect(judge.mock.calls[0]![1].candidateFrames).toBeUndefined()
    expect(judge.mock.calls[0]![1].rubricKind).toBe('clip-still')
  })

  it.each([false, true])(
    'at the still cap preserves the best image, using the last landed on equal scores (tie=%s)',
    async (tie) => {
      const lineageId = randomUUID()
      const event = seedVideo().event
      const first = seedRevision('image')
      const last = seedRevision('image')
      app.clipQc.setPreferences(projectId, { autoRegen: false })
      judge.mockImplementation(async (_project, input) => judgement(input, 6))
      db.prepare('UPDATE storyboard_clips SET image_asset_revision_id=? WHERE id=?').run(
        first,
        clipId
      )
      app.clipQc.onClipStillCompletion({
        ...event,
        ownerType: 'storyboard-clip',
        ownerId: clipId,
        provenance: { normalizedSettings: { clipQc: { lineageId, attempt: 0 } } }
      })
      await app.work.drainProject(projectId)
      app.clipQc.setPreferences(projectId, { autoRegen: true })
      judge.mockImplementation(async (_project, input) => judgement(input, tie ? 6 : 2))
      db.prepare('UPDATE storyboard_clips SET image_asset_revision_id=? WHERE id=?').run(
        last,
        clipId
      )
      db.prepare(
        `INSERT INTO reference_bindings
        (id,owner_type,owner_id,role,asset_revision_id,order_key)
        VALUES (?,'clip',?,'general',?,'U')`
      ).run(randomUUID(), slotId, last)
      app.clipQc.onClipStillCompletion({
        ...event,
        ownerType: 'storyboard-clip',
        ownerId: clipId,
        provenance: { normalizedSettings: { clipQc: { lineageId, attempt: 2 } } }
      })
      await app.work.drainProject(projectId)
      expect(
        app.clipQc.listResults(projectId, {}).find((row) => row.candidateRevisionId === last)
      ).toMatchObject({ status: 'exhausted' })
      expect(
        db.prepare('SELECT image_asset_revision_id FROM storyboard_clips WHERE id=?').get(clipId)
      ).toEqual({ image_asset_revision_id: tie ? last : first })
      expect(
        db
          .prepare(
            "SELECT asset_revision_id FROM reference_bindings WHERE owner_type='clip' AND owner_id=?"
          )
          .all(slotId)
      ).toEqual([{ asset_revision_id: tie ? last : first }])
      expect(
        db.prepare('SELECT id FROM asset_revisions WHERE id IN (?,?)').all(first, last)
      ).toHaveLength(2)
    }
  )

  it('records a submitted regeneration that later fails as blocked', async () => {
    judge.mockImplementation(async (_project, input) => judgement(input, 3))
    app.clipQc.onClipVideoCompletion(seedVideo().event)
    await app.work.drainProject(projectId)
    const result = app.clipQc.listResults(projectId, {})[0]!
    expect(result.status).toBe('regenerating')
    db.prepare(
      "UPDATE generation_jobs SET state='failed',error_message='Provider rejected the retry' WHERE id=?"
    ).run(result.regenJobId)
    app.clipQc.onGenerationEvent({
      projectId,
      job: app.generation.get(projectId, result.regenJobId!)
    })
    await app.work.drainProject(projectId)
    expect(app.clipQc.listResults(projectId, {})[0]).toMatchObject({
      status: 'regen-blocked',
      errorMessage: expect.stringContaining('Provider rejected')
    })
  })

  it('blocks regeneration when another clip-owned video job is active', async () => {
    judge.mockImplementation(async (_project, input) => judgement(input, 3))
    const { event } = seedVideo()
    seedVideo({ state: 'running' })
    app.clipQc.onClipVideoCompletion(event)
    await app.work.drainProject(projectId)
    expect(app.clipQc.listResults(projectId, {})[0]).toMatchObject({
      status: 'regen-blocked',
      errorMessage: expect.stringMatching(/already running/i)
    })
  })

  it('enforces the lineage cap and promotes its highest-scoring take without deleting takes', async () => {
    const lineageId = randomUUID()
    app.clipQc.setPreferences(projectId, {
      autoJudgeVideos: true,
      autoJudgeStills: true,
      autoRegen: false,
      maxRegens: 2
    })
    judge.mockImplementation(async (_project, input) => judgement(input, 6))
    const best = seedVideo({ lineageId, attempt: 0 })
    app.clipQc.onClipVideoCompletion(best.event)
    await app.work.drainProject(projectId)
    app.clipQc.setPreferences(projectId, {
      autoJudgeVideos: true,
      autoJudgeStills: true,
      autoRegen: true,
      maxRegens: 2
    })
    judge.mockImplementation(async (_project, input) => judgement(input, 2))
    const last = seedVideo({ lineageId, attempt: 2 })
    const submit = vi.spyOn(app.generation, 'submit')
    app.clipQc.onClipVideoCompletion(last.event)
    await app.work.drainProject(projectId)
    expect(
      app.clipQc.listResults(projectId, {}).find((row) => row.takeId === last.take.id)
    ).toMatchObject({ status: 'exhausted', attempt: 2 })
    expect(
      db
        .prepare('SELECT active_video_take_id,active_asset_revision_id FROM clip_slots WHERE id=?')
        .get(slotId)
    ).toEqual({ active_video_take_id: best.take.id, active_asset_revision_id: best.revisionId })
    expect(db.prepare('SELECT id FROM clip_takes').all()).toHaveLength(2)
    expect(submit).not.toHaveBeenCalled()
  })

  it('leaves stamped storyboard images unchanged and setup retries pending human approval', async () => {
    const stillId = seedRevision('image')
    const cardId = randomUUID()
    const setupId = randomUUID()
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO scene_cards (id,scene_id,status,model_id,created_at,updated_at)
      VALUES (?,?,'approved','fixture',?,?)`
    ).run(cardId, draftSceneId, now, now)
    db.prepare(
      `INSERT INTO scene_setups
      (id,card_id,code,name,kind,framing,eyeline,still_prompt,still_status,still_asset_revision_id,
       approved_revision_id,order_key,created_at,updated_at)
      VALUES (?,?,'S1','Master','master','wide','forward','Fixed office','approved',?,?,'U',?,?)`
    ).run(setupId, cardId, stillId, stillId, now, now)
    db.prepare(
      `INSERT INTO scene_ledger_rows
      (id,card_id,clip_id,setup_id,blocking,state_axis,delta_prompt,created_at,updated_at)
      VALUES (?,?,?,?,'{}','calm','Mara looks up.',?,?)`
    ).run(randomUUID(), cardId, clipId, setupId, now, now)
    db.prepare('UPDATE storyboard_clips SET image_asset_revision_id=? WHERE id=?').run(
      stillId,
      clipId
    )
    const generate = vi.spyOn(app.storyboard, 'generateSetupStill').mockImplementation(() => {
      const nextRevision = seedRevision('image')
      db.prepare(
        `INSERT INTO scene_setup_attempts (id,setup_id,asset_revision_id,created_at)
        VALUES (?,?,?,?)`
      ).run(randomUUID(), setupId, nextRevision, now)
      return { id: randomUUID() } as never
    })
    const event = seedVideo().event
    app.clipQc.onClipStillCompletion({ ...event, ownerType: 'storyboard-clip', ownerId: clipId })
    await app.work.drainProject(projectId)
    expect(judge).not.toHaveBeenCalled()
    app.clipQc.onSetupStillJudged({
      projectId,
      setupId,
      revisionId: stillId,
      judgement: judgement(
        {
          candidateRevisionId: stillId,
          brief: 'Fixed office',
          referenceRevisionIds: [],
          rubricKind: 'setup-still'
        },
        3
      ),
      brief: 'Fixed office',
      referenceRevisionIds: []
    })
    await app.work.drainProject(projectId)
    expect(generate).toHaveBeenCalledOnce()
    const submitted = app.clipQc.listResults(projectId, {}).find((row) => row.setupId === setupId)!
    expect(submitted.status).toBe('regenerating')
    app.clipQc.onGenerationEvent({
      projectId,
      job: {
        ...app.generation.get(projectId, event.jobId),
        id: submitted.regenJobId!,
        ownerType: 'scene-setup',
        ownerId: setupId,
        state: 'succeeded'
      }
    })
    expect(
      app.clipQc.listResults(projectId, {}).find((row) => row.setupId === setupId)
    ).toMatchObject({ status: 'needs-approval' })
    expect(
      db.prepare('SELECT image_asset_revision_id FROM storyboard_clips WHERE id=?').get(clipId)
    ).toEqual({ image_asset_revision_id: stillId })
    expect(
      db.prepare('SELECT approved_revision_id FROM scene_setups WHERE id=?').get(setupId)
    ).toEqual({ approved_revision_id: stillId })
  })
})
