import { createHash, randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_JUDGE_MODEL,
  deriveVerdict,
  imageJudgementSchema,
  JUDGE_IMAGE_MAX_PX,
  JUDGE_MAX_TOKENS,
  JUDGE_PROMPT_VERSION,
  JUDGE_TEMPERATURE,
  rawJudgeVerdictSchema,
  type ImageJudgement,
  type ImageJudgementEvent,
  type JudgeRubricKind,
  type RawJudgeVerdict
} from '@shared/domain/image-judgement'
import type { Database } from '../db/driver'
import type { FalQueueAdapter } from '../generation/adapter'
import { runFfmpeg } from '../media/ffmpeg'
import { judgeSystemPrompt, judgeUserPrompt } from './image-judge-prompts'
import type { Logger } from './logger'
import type { MediaService } from './media'
import type { ProjectSessionService } from './project-session'
import type { ProductionOperationsService } from './production-operations'

const ENDPOINT = 'openrouter/router/vision'
const TIMEOUT_MS = 120_000
const POLL_INTERVAL_MS = 1_500

const wait = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

export interface ImageJudgeServiceOptions {
  session: ProjectSessionService
  media: MediaService
  adapter: FalQueueAdapter
  logger: Logger
  emit: (event: ImageJudgementEvent) => void
  operations?: ProductionOperationsService
}

export interface JudgeImageInput {
  candidateRevisionId: string
  /** Time-ordered video frames. The first frame remains the persistence/cache key. */
  candidateFrames?: Array<{ revisionId: string; label: string }>
  brief: string
  referenceRevisionIds: string[]
  referenceRoles?: Record<string, string>
  rubricKind: JudgeRubricKind
  priorCritiques?: string[]
  force?: boolean
  /** OpenRouter model id; defaults to DEFAULT_JUDGE_MODEL. */
  judgeModel?: string
}

interface JudgementRow {
  id: string
  candidate_revision_id: string
  rubric_kind: JudgeRubricKind
  status: 'judged' | 'error'
  verdict: 'pass' | 'fail' | null
  score: number | null
  issues_json: string
  critique: string | null
  raw_output: string | null
  reference_revision_ids_json: string
  brief: string
  judge_model: string
  prompt_version: string
  error_message: string | null
  created_at: string
}

export class ImageJudgeService {
  private readonly referenceUploadCache = new Map<string, string>()

  constructor(private readonly options: ImageJudgeServiceOptions) {}

  async judgeImage(projectId: string, input: JudgeImageInput): Promise<ImageJudgement> {
    if (
      input.candidateFrames &&
      (input.candidateFrames.length === 0 ||
        input.candidateFrames[0]!.revisionId !== input.candidateRevisionId)
    ) {
      throw new Error('Candidate video frames must be nonempty and start with candidateRevisionId')
    }
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    if (!input.force) {
      // Transport/parse errors are never sticky: only completed judgements
      // satisfy the cache, so a later call retries the VLM.
      const cached = this.findStored(db, input, { judgedOnly: true })
      if (cached) return cached
    }
    const operation = this.options.operations?.start(projectId, {
      kind: 'image-judge',
      targetId: input.candidateRevisionId,
      input: {
        ...input,
        endpointId: ENDPOINT,
        judgeModel: input.judgeModel ?? DEFAULT_JUDGE_MODEL,
        promptVersion: judgementContextVersion(input)
      }
    })
    const evidence: Record<string, unknown> = {}

    this.emitSafely({
      projectId,
      revisionId: input.candidateRevisionId,
      rubricKind: input.rubricKind,
      phase: 'judging'
    })

    let rawOutput: string | null = null
    try {
      const referenceFiles = input.referenceRevisionIds.map((revisionId) => ({
        revisionId,
        file: this.options.media.getRevisionFile(projectId, revisionId)
      }))
      const candidateUrls: string[] = []
      for (const { revisionId } of input.candidateFrames ?? [
        { revisionId: input.candidateRevisionId }
      ]) {
        const file = this.options.media.getRevisionFile(projectId, revisionId)
        // Candidate frames are one-shot evidence, never reference-cache entries.
        candidateUrls.push(
          await this.downscaleAndUpload(projectId, projectPath, revisionId, file.absolutePath)
        )
      }
      const referenceUrls: string[] = []
      for (const { revisionId, file } of referenceFiles) {
        const cacheKey = `${projectId}:${revisionId}`
        let url = this.referenceUploadCache.get(cacheKey)
        if (!url) {
          url = await this.downscaleAndUpload(projectId, projectPath, revisionId, file.absolutePath)
          this.referenceUploadCache.set(cacheKey, url)
        }
        referenceUrls.push(url)
      }

      const referenceRoles = input.referenceRevisionIds.map((revisionId) => ({
        revisionId,
        role: input.referenceRoles?.[revisionId] ?? 'reference'
      }))
      const providerInput = {
        model: input.judgeModel ?? DEFAULT_JUDGE_MODEL,
        prompt: judgeUserPrompt(input.rubricKind, {
          brief: input.brief,
          referenceRoles,
          candidateFrameLabels: input.candidateFrames?.map((frame) => frame.label)
        }),
        system_prompt: judgeSystemPrompt(input.priorCritiques),
        image_urls: [...candidateUrls, ...referenceUrls],
        temperature: JUDGE_TEMPERATURE,
        max_tokens: JUDGE_MAX_TOKENS
      }
      evidence.providerInput = providerInput
      if (operation)
        this.options.operations!.update(projectId, operation.id, {
          status: 'running',
          result: { ...evidence }
        })
      rawOutput = await this.submitAndWait(providerInput, {
        onSubmitted: (requestId) => {
          evidence.requestId = requestId
          evidence.acceptedAt = new Date().toISOString()
          if (operation)
            this.options.operations!.update(projectId, operation.id, {
              jobIds: [requestId],
              result: { ...evidence }
            })
        },
        onResult: (result) => {
          evidence.providerOutput = result
          evidence.completedAt = new Date().toISOString()
          if (operation)
            this.options.operations!.update(projectId, operation.id, { result: { ...evidence } })
        }
      })
      evidence.rawOutput = rawOutput
      const parsed = parseVerdict(rawOutput)
      if (!parsed.success) throw new Error(parsed.error)

      const verdict = deriveVerdict(parsed.data.score)
      if (parsed.data.pass !== (verdict === 'pass')) {
        this.options.logger.warn('Image judge pass boolean disagreed with numeric score', {
          projectId,
          revisionId: input.candidateRevisionId,
          rubricKind: input.rubricKind,
          modelPass: parsed.data.pass,
          score: parsed.data.score,
          derivedVerdict: verdict
        })
      }
      const judgement = this.persist(db, input, {
        status: 'judged',
        verdict,
        score: parsed.data.score,
        issues: parsed.data.issues,
        critique: parsed.data.fix_instructions,
        rawOutput,
        errorMessage: null
      })
      if (operation)
        this.options.operations!.update(projectId, operation.id, {
          status: 'completed',
          result: { ...evidence, judgement }
        })
      this.emitSafely({
        projectId,
        revisionId: input.candidateRevisionId,
        rubricKind: input.rubricKind,
        phase: 'judged',
        judgement
      })
      return judgement
    } catch (error) {
      const message = errorMessage(error)
      this.options.logger.error('Image judging failed', {
        projectId,
        revisionId: input.candidateRevisionId,
        rubricKind: input.rubricKind,
        error: message
      })
      const judgement = this.persist(db, input, {
        status: 'error',
        verdict: null,
        score: null,
        issues: [],
        critique: null,
        rawOutput,
        errorMessage: message
      })
      if (operation)
        this.options.operations!.update(projectId, operation.id, {
          status: 'failed',
          error: message,
          result: { ...evidence, judgement }
        })
      this.emitSafely({
        projectId,
        revisionId: input.candidateRevisionId,
        rubricKind: input.rubricKind,
        phase: 'judge-error',
        judgement
      })
      return judgement
    }
  }

  listJudgements(projectId: string, revisionIds: string[]): ImageJudgement[] {
    if (revisionIds.length === 0) return []
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const placeholders = revisionIds.map(() => '?').join(', ')
    return db
      .prepare(
        `SELECT * FROM image_judgements
         WHERE candidate_revision_id IN (${placeholders})
         ORDER BY created_at, id`
      )
      .all<JudgementRow>(...revisionIds)
      .map(mapJudgementRow)
  }

  private findStored(
    db: Database,
    input: JudgeImageInput,
    opts: { judgedOnly: boolean }
  ): ImageJudgement | undefined {
    const row = db
      .prepare(
        `SELECT * FROM image_judgements
         WHERE candidate_revision_id = ? AND rubric_kind = ?
           AND judge_model = ? AND prompt_version = ?
           ${opts.judgedOnly ? "AND status = 'judged'" : ''}`
      )
      .get<JudgementRow>(
        input.candidateRevisionId,
        input.rubricKind,
        input.judgeModel ?? DEFAULT_JUDGE_MODEL,
        judgementContextVersion(input)
      )
    return row ? mapJudgementRow(row) : undefined
  }

  private async downscaleAndUpload(
    projectId: string,
    projectPath: string,
    revisionId: string,
    sourcePath: string
  ): Promise<string> {
    const tempPath = join(projectPath, 'temp', `${randomUUID()}.jpg`)
    try {
      await runFfmpeg([
        '-y',
        '-i',
        sourcePath,
        '-vf',
        `scale='min(${JUDGE_IMAGE_MAX_PX},iw)':-2`,
        '-q:v',
        '4',
        tempPath
      ])
      return await this.options.adapter.uploadFile(tempPath)
    } finally {
      void rm(tempPath, { force: true }).catch((error) => {
        this.options.logger.warn('Image judge temp file cleanup failed', {
          projectId,
          revisionId,
          tempPath,
          error: errorMessage(error)
        })
      })
    }
  }

  private async submitAndWait(
    input: Record<string, unknown>,
    evidence: { onSubmitted: (requestId: string) => void; onResult: (result: unknown) => void }
  ): Promise<string> {
    const { requestId } = await this.options.adapter.submit(ENDPOINT, input)
    evidence.onSubmitted(requestId)
    const deadline = Date.now() + TIMEOUT_MS
    while (true) {
      if (Date.now() >= deadline) {
        try {
          await this.options.adapter.cancel(ENDPOINT, requestId)
        } catch (error) {
          this.options.logger.warn('Image judge cancellation failed', {
            requestId,
            error: errorMessage(error)
          })
        }
        throw new Error('Image judge request timed out after 120 seconds')
      }
      const status = await this.options.adapter.status(ENDPOINT, requestId)
      if (status.phase === 'completed') break
      await wait(POLL_INTERVAL_MS)
    }
    const result = await this.options.adapter.result(ENDPOINT, requestId)
    evidence.onResult(result)
    const root = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
    const data =
      root['data'] && typeof root['data'] === 'object'
        ? (root['data'] as Record<string, unknown>)
        : root
    if (typeof data['output'] !== 'string') {
      throw new Error('Image judge result has no output text')
    }
    return data['output']
  }

  private persist(
    db: Database,
    input: JudgeImageInput,
    result: {
      status: 'judged' | 'error'
      verdict: 'pass' | 'fail' | null
      score: number | null
      issues: string[]
      critique: string | null
      rawOutput: string | null
      errorMessage: string | null
    }
  ): ImageJudgement {
    const createdAt = new Date().toISOString()
    db.prepare(
      `INSERT INTO image_judgements
         (id, candidate_revision_id, rubric_kind, status, verdict, score, issues_json,
          critique, raw_output, reference_revision_ids_json, brief, judge_model,
          prompt_version, error_message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(candidate_revision_id, rubric_kind, judge_model, prompt_version) DO UPDATE SET
         status = excluded.status,
         verdict = excluded.verdict,
         score = excluded.score,
         issues_json = excluded.issues_json,
         critique = excluded.critique,
         raw_output = excluded.raw_output,
         reference_revision_ids_json = excluded.reference_revision_ids_json,
         brief = excluded.brief,
         error_message = excluded.error_message,
         created_at = excluded.created_at`
    ).run(
      randomUUID(),
      input.candidateRevisionId,
      input.rubricKind,
      result.status,
      result.verdict,
      result.score,
      JSON.stringify(result.issues),
      result.critique,
      result.rawOutput,
      JSON.stringify(input.referenceRevisionIds),
      input.brief,
      input.judgeModel ?? DEFAULT_JUDGE_MODEL,
      judgementContextVersion(input),
      result.errorMessage,
      createdAt
    )
    const stored = this.findStored(db, input, { judgedOnly: false })
    if (!stored) throw new Error('Image judgement was not persisted')
    return stored
  }

  private emitSafely(event: ImageJudgementEvent): void {
    try {
      this.options.emit(event)
    } catch (error) {
      this.options.logger.warn('Image judgement event could not be emitted', {
        projectId: event.projectId,
        revisionId: event.revisionId,
        error: errorMessage(error)
      })
    }
  }
}

export function parseVerdict(
  raw: string
): { success: true; data: RawJudgeVerdict } | { success: false; error: string } {
  const stripped = raw
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/, '')
    .replace(/\s*```$/, '')
  const objectText = firstBalancedObject(stripped)
  if (!objectText) return { success: false, error: 'Image judge output contained no JSON object' }

  let value: unknown
  try {
    value = JSON.parse(objectText)
  } catch (error) {
    return { success: false, error: `Image judge JSON parse error: ${errorMessage(error)}` }
  }
  const parsed = rawJudgeVerdictSchema.safeParse(value)
  return parsed.success
    ? { success: true, data: parsed.data }
    : {
        success: false,
        error: `Image judge schema mismatch: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
          .join('; ')}`
      }
}

function firstBalancedObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let quoted = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const character = text[index]
    if (quoted) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') quoted = false
      continue
    }
    if (character === '"') quoted = true
    else if (character === '{') depth += 1
    else if (character === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return null
}

function mapJudgementRow(row: JudgementRow): ImageJudgement {
  return imageJudgementSchema.parse({
    id: row.id,
    candidateRevisionId: row.candidate_revision_id,
    rubricKind: row.rubric_kind,
    status: row.status,
    verdict: row.verdict,
    score: row.score,
    issues: JSON.parse(row.issues_json),
    critique: row.critique,
    referenceRevisionIds: JSON.parse(row.reference_revision_ids_json),
    brief: row.brief,
    judgeModel: row.judge_model,
    promptVersion: row.prompt_version,
    errorMessage: row.error_message,
    createdAt: row.created_at
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A verdict applies only to the exact brief and ordered reference evidence. */
export function judgementContextVersion(input: JudgeImageInput): string {
  const context = {
    brief: input.brief,
    references: input.referenceRevisionIds.map((id) => ({
      id,
      role: input.referenceRoles?.[id] ?? null
    })),
    priorCritiques: input.priorCritiques ?? [],
    // Omit the key for existing single-image flows to preserve their exact cache hash.
    ...(input.candidateFrames ? { candidateFrames: input.candidateFrames } : {})
  }
  return `${JUDGE_PROMPT_VERSION}:${createHash('sha256').update(JSON.stringify(context)).digest('hex')}`
}
