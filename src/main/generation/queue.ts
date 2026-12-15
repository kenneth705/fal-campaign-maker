import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
  generationJobSchema,
  submitGenerationRequestSchema,
  type GenerationEvent,
  type GenerationJob,
  type GenerationJobState,
  type SubmitGenerationRequest
} from '@shared/domain/jobs'
import { AppError } from '@shared/ipc/envelope'
import { keyBetween } from '@shared/util/order-key'
import { planReorder } from '@shared/util/reorder'
import type { Database } from '../db/driver'
import type { SettingsRepository } from '../repositories/settings'
import type { CatalogService } from '../services/catalog'
import type { Logger } from '../services/logger'
import type { MediaService } from '../services/media'
import type { ProjectSessionService } from '../services/project-session'
import { markRemoteFailure, type FalQueueAdapter } from './adapter'

interface JobRow {
  id: string
  project_id: string
  owner_type: GenerationJob['ownerType']
  owner_id: string
  batch_id: string | null
  state: GenerationJobState
  media_kind: GenerationJob['mediaKind']
  model_family_id: string
  endpoint_id: string
  endpoint_schema_fingerprint: string
  capability: string
  provider_input: string
  uploads_json: string
  provenance_json: string
  display_name: string
  attach_to_slot: number
  fal_request_id: string | null
  attempt: number
  progress_message: string | null
  error_message: string | null
  provider_output_metadata: string | null
  result_metadata: string | null
  result_asset_id: string | null
  resume_state: GenerationJobState | null
  order_key: string | null
  created_at: string
  updated_at: string
  started_at: string | null
  completed_at: string | null
}

interface DurableUpload {
  payloadPath: string
  localPath: string
  uploadedUrl?: string
}

const terminalStates = new Set<GenerationJobState>(['succeeded', 'failed', 'cancelled'])
const runnableStates = [
  'draft',
  'uploading-inputs',
  'submitting',
  'queued',
  'running',
  'downloading-result',
  'ingesting-result'
] as const

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function toJob(row: JobRow): GenerationJob {
  return generationJobSchema.parse({
    id: row.id,
    projectId: row.project_id,
    ownerType: row.owner_type,
    ownerId: row.owner_id || null,
    batchId: row.batch_id,
    state: row.state,
    mediaKind: row.media_kind,
    displayName: row.display_name,
    familyId: row.model_family_id,
    endpointId: row.endpoint_id,
    capability: row.capability,
    falRequestId: row.fal_request_id,
    attempts: row.attempt,
    progressMessage: row.progress_message,
    errorMessage: row.error_message,
    orderKey: row.order_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    resultAssetId: row.result_asset_id
  })
}

function setPayloadPath(input: Record<string, unknown>, path: string, value: string): void {
  const append = path.endsWith('[]')
  const parts = (append ? path.slice(0, -2) : path).split('.').filter(Boolean)
  if (parts.length === 0)
    throw new AppError('INVALID_INPUT', `Invalid upload payload path: ${path}`)
  let cursor: Record<string, unknown> = input
  for (const part of parts.slice(0, -1)) {
    const existing = cursor[part]
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) cursor[part] = {}
    cursor = cursor[part] as Record<string, unknown>
  }
  const leaf = parts.at(-1) as string
  if (append) {
    const existing = cursor[leaf]
    if (existing !== undefined && !Array.isArray(existing)) {
      throw new AppError('INVALID_INPUT', `Upload append path is not an array: ${path}`)
    }
    const target = existing ?? []
    if (existing === undefined) cursor[leaf] = target
    ;(target as unknown[]).push(value)
  } else {
    cursor[leaf] = value
  }
}

function outputUrl(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record['url'] === 'string') return record['url']
  for (const key of ['video', 'image', 'audio', 'audio_file']) {
    const found = outputUrl(record[key])
    if (found) return found
  }
  const images = record['images']
  if (Array.isArray(images)) {
    const found = outputUrl(images[0])
    if (found) return found
  }
  return outputUrl(record['data'])
}

function resultExtension(url: string, kind: GenerationJob['mediaKind']): string {
  try {
    const extension = extname(new URL(url).pathname).toLowerCase()
    if (/^\.[a-z0-9]{1,10}$/.test(extension)) return extension
  } catch {
    // Provider URLs should be valid, but use a media-safe extension if not.
  }
  return kind === 'video' ? '.mp4' : kind === 'image' ? '.png' : '.wav'
}

export interface GenerationQueueDependencies {
  session: ProjectSessionService
  media: MediaService
  catalog: CatalogService
  settings: SettingsRepository
  adapter: FalQueueAdapter
  logger: Logger
  emit: (event: GenerationEvent) => void
  now?: () => Date
  uuid?: () => string
  pollIntervalMs?: number
  slowPollIntervalMs?: number
}

export interface CompletionEvent {
  projectId: string
  ownerType: string
  ownerId: string | null
  jobId: string
  batchId: string | null
  state: GenerationJobState
  capability: string
  familyId: string
  provenance: Record<string, unknown>
  providerOutputMetadata: Record<string, unknown>
  resultAssetId: string | null
}

export type CompletionHandler = (event: CompletionEvent) => Promise<void> | void

export class GenerationQueue {
  private readonly active = new Map<string, { projectId: string; promise: Promise<void> }>()
  private readonly suspended = new Set<string>()
  private readonly cancellations = new Map<string, { projectId: string; promise: Promise<void> }>()
  private readonly pollWake = new Map<string, () => void>()
  private scheduling = false
  private disposed = false
  private readonly now: () => Date
  private readonly uuid: () => string
  private readonly pollIntervalMs: number
  private readonly slowPollIntervalMs: number
  private readonly completionHandlers = new Map<string, CompletionHandler>()

  constructor(private readonly deps: GenerationQueueDependencies) {
    this.now = deps.now ?? (() => new Date())
    this.uuid = deps.uuid ?? randomUUID
    this.pollIntervalMs = deps.pollIntervalMs ?? 1_500
    this.slowPollIntervalMs = deps.slowPollIntervalMs ?? 3_000
  }

  registerCompletionHandler(ownerType: string, handler: CompletionHandler): void {
    this.completionHandlers.set(ownerType, handler)
  }

  getConcurrency(): number {
    const configured = this.deps.settings.get<number>('generation_concurrency') ?? 2
    return Math.max(1, Math.min(8, Math.trunc(configured)))
  }

  setConcurrency(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > 8) {
      throw new AppError('INVALID_INPUT', 'Generation concurrency must be between 1 and 8')
    }
    this.deps.settings.set('generation_concurrency', limit)
    const projectId = this.deps.session.openProjectId()
    if (projectId) this.wake(projectId)
  }

  submit(request: SubmitGenerationRequest): GenerationJob {
    return this.insert(request, null)
  }

  submitBatch(requests: SubmitGenerationRequest[]): GenerationJob[] {
    const batchId = this.uuid()
    return requests.map((request) => this.insert(request, batchId))
  }

  private insert(request: SubmitGenerationRequest, batchId: string | null): GenerationJob {
    const parsed = submitGenerationRequestSchema.safeParse(request)
    if (!parsed.success) {
      throw new AppError(
        'INVALID_INPUT',
        'Generation request failed validation',
        parsed.error.issues
      )
    }
    const input = parsed.data
    const families = this.deps.catalog.listFamilies()
    const family = families.find(({ id }) => id === input.familyId)
    // Custom LoRA families own NO endpoint rows — they DELEGATE to endpoints
    // named in their config, which live under a hidden (disabled) base family.
    // The submitting family must be enabled and the REAL endpoint row active;
    // the base family's enabled flag is deliberately irrelevant (it exists
    // only to keep the /lora endpoint out of normal pickers).
    const delegated = family?.loraConfig
      ? new Set(Object.values(family.loraConfig.endpoints))
      : null
    const endpoint = delegated?.has(input.endpointId)
      ? families
          .flatMap((candidate) => candidate.endpoints)
          .find(({ endpointId }) => endpointId === input.endpointId)
      : family?.endpoints.find(({ endpointId }) => endpointId === input.endpointId)
    if (!family?.enabled || !endpoint || endpoint.status !== 'active') {
      throw new AppError('INVALID_INPUT', 'Generation endpoint is not active in an enabled family')
    }
    if (endpoint.capability !== input.capability) {
      throw new AppError(
        'INVALID_INPUT',
        'Generation capability does not match the catalog endpoint'
      )
    }
    const { db } = this.deps.session.getOpenProjectContext(input.projectId)
    const id = this.uuid()
    const timestamp = this.now().toISOString()
    db.transaction(() => {
      const maximum = db
        .prepare('SELECT MAX(order_key) AS order_key FROM generation_jobs')
        .get<{ order_key: string | null }>()?.order_key
      const orderKey = keyBetween(maximum ?? null, null)
      db.prepare(
        `INSERT INTO generation_jobs (
          id, project_id, owner_type, owner_id, batch_id, state, media_kind,
          model_family_id, endpoint_id, endpoint_schema_fingerprint, capability,
          provider_input, uploads_json, provenance_json, display_name, attach_to_slot,
          fal_request_id, attempt, order_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`
      ).run(
        id,
        input.projectId,
        input.ownerType,
        input.ownerId ?? '',
        batchId,
        input.mediaKind,
        input.familyId,
        input.endpointId,
        endpoint.schemaFingerprint,
        input.capability,
        JSON.stringify(input.providerInput),
        // Resolve revision ids to durable local paths now, inside the project
        // session, so the upload worker needs no renderer-supplied paths.
        JSON.stringify(
          input.uploads.map((upload) => ({
            payloadPath: upload.payloadPath,
            localPath: this.deps.media.getRevisionFile(input.projectId, upload.revisionId)
              .absolutePath
          }))
        ),
        JSON.stringify(input.provenance),
        input.displayName,
        Number(input.attachToSlot),
        orderKey,
        timestamp,
        timestamp
      )
      this.insertEvent(db, id, 'draft', 'state-transition', null, timestamp)
    })
    const job = this.get(input.projectId, id)
    this.deps.emit({ projectId: input.projectId, job })
    this.wake(input.projectId)
    return job
  }

  list(projectId: string, filter?: { state?: GenerationJobState }): GenerationJob[] {
    const { db } = this.deps.session.getOpenProjectContext(projectId)
    const rows = filter?.state
      ? db
          .prepare(
            'SELECT * FROM generation_jobs WHERE project_id = ? AND state = ? ORDER BY order_key, created_at, rowid'
          )
          .all<JobRow>(projectId, filter.state)
      : db
          .prepare(
            'SELECT * FROM generation_jobs WHERE project_id = ? ORDER BY order_key, created_at, rowid'
          )
          .all<JobRow>(projectId)
    return rows.map(toJob)
  }

  get(jobId: string): GenerationJob
  get(projectId: string, jobId: string): GenerationJob
  get(projectOrJobId: string, possibleJobId?: string): GenerationJob {
    const jobId = possibleJobId ?? projectOrJobId
    const context = possibleJobId
      ? this.deps.session.getOpenProjectContext(projectOrJobId)
      : this.currentContextForJob(jobId)
    return toJob(this.requireRow(context.db, jobId))
  }

  async cancel(jobId: string): Promise<void> {
    const context = this.currentContextForJob(jobId)
    const row = this.requireRow(context.db, jobId)
    if (terminalStates.has(row.state)) return
    if (row.state === 'submitting' && !row.fal_request_id) {
      this.transition(context.db, row, 'cancelling', {
        progress_message: 'Cancellation requested; waiting for the provider submission response'
      })
      return
    }
    if (!row.fal_request_id) {
      this.transition(context.db, row, 'cancelled', { completed_at: this.now().toISOString() })
      this.wake(row.project_id)
      return
    }
    await this.cancelRemote(context.db, row)
  }

  private cancelRemote(db: Database, row: JobRow): Promise<void> {
    const existing = this.cancellations.get(row.id)
    if (existing) return existing.promise
    if (row.state !== 'cancelling') this.transition(db, row, 'cancelling')
    const promise = (async () => {
      let failure: string | null = null
      try {
        await this.deps.adapter.cancel(row.endpoint_id, row.fal_request_id!)
      } catch (error) {
        failure = `Remote cancellation was not confirmed; the provider may still be running: ${error instanceof Error ? error.message : String(error)}`
        this.deps.logger.warn('Remote generation cancellation failed', {
          jobId: row.id,
          error: failure
        })
      }
      const current = this.requireRow(db, row.id)
      if (!terminalStates.has(current.state)) {
        if (failure)
          db.prepare('UPDATE generation_jobs SET error_message = ? WHERE id = ?').run(
            failure,
            row.id
          )
        this.transition(db, current, 'cancelled', {
          completed_at: this.now().toISOString(),
          progress_message:
            failure ?? 'Provider cancellation requested; late results will not be attached'
        })
        this.insertEvent(
          db,
          row.id,
          'cancelled',
          failure ? 'remote-cancel-unconfirmed' : 'late-result-guard',
          failure,
          this.now().toISOString()
        )
      }
    })().finally(() => {
      this.cancellations.delete(row.id)
      this.pollWake.get(row.id)?.()
      const projectId = this.deps.session.openProjectId()
      if (projectId) this.wake(projectId)
    })
    this.cancellations.set(row.id, { projectId: row.project_id, promise })
    return promise
  }

  /** Trash/close prep: cancels every non-terminal job in the OPEN project. */
  async cancelAllForOpenProject(projectId: string): Promise<void> {
    for (const job of this.list(projectId)) {
      if (!terminalStates.has(job.state)) await this.cancel(job.id)
    }
  }

  retry(jobId: string): GenerationJob {
    const { db } = this.currentContextForJob(jobId)
    const row = this.requireRow(db, jobId)
    if (row.state !== 'failed' && row.state !== 'cancelled') {
      throw new AppError('INVALID_INPUT', 'Only failed or cancelled generation jobs can be retried')
    }
    if (!row.fal_request_id && row.error_message?.startsWith('Submission outcome unknown')) {
      throw new AppError(
        'CONFLICT',
        'Submission outcome unknown — check the provider request history before submitting another generation. This job cannot be retried automatically.'
      )
    }
    let state: GenerationJobState = 'draft'
    let requestId = row.fal_request_id
    if (row.state === 'failed' && requestId) {
      state =
        row.resume_state === 'ingesting-result'
          ? 'ingesting-result'
          : row.resume_state === 'downloading-result'
            ? 'downloading-result'
            : 'queued'
    } else if (row.state === 'cancelled') {
      requestId = null
    }
    const timestamp = this.now().toISOString()
    db.prepare(
      `UPDATE generation_jobs SET state = ?, fal_request_id = ?, error = NULL,
       error_message = NULL, progress_message = NULL, completed_at = NULL,
       resume_state = NULL, provider_output_metadata = ?, result_metadata = ?,
       result_asset_id = ?, updated_at = ? WHERE id = ?`
    ).run(
      state,
      requestId,
      row.state === 'cancelled' ? null : row.provider_output_metadata,
      row.state === 'cancelled' ? null : row.result_metadata,
      row.state === 'cancelled' ? null : row.result_asset_id,
      timestamp,
      jobId
    )
    this.insertEvent(db, jobId, state, 'retry', null, timestamp)
    const job = this.get(row.project_id, jobId)
    this.deps.emit({ projectId: row.project_id, job })
    this.wake(row.project_id)
    return job
  }

  reorder(jobId: string, targetJobId: string, side: 'before' | 'after'): { moved: boolean } {
    const { db } = this.currentContextForJob(jobId)
    const row = this.requireRow(db, jobId)
    if (row.state !== 'draft' || this.active.has(jobId)) {
      throw new AppError('INVALID_INPUT', 'Only inactive draft generation jobs can be reordered')
    }
    const target = db.prepare('SELECT * FROM generation_jobs WHERE id = ?').get<JobRow>(targetJobId)
    if (!target || target.project_id !== row.project_id || target.state !== 'draft') {
      throw new AppError(
        'INVALID_INPUT',
        'The reorder target must be a draft job in the same project'
      )
    }

    const ordered = db
      .prepare(
        `SELECT id, order_key FROM generation_jobs
         WHERE project_id = ? AND state = 'draft'
         ORDER BY order_key, created_at, rowid`
      )
      .all<{ id: string; order_key: string }>(row.project_id)
      .map(({ id, order_key }) => ({ id, orderKey: order_key }))
    const orderKey = planReorder(ordered, jobId, targetJobId, side)
    if (orderKey === null) return { moved: false }

    db.prepare('UPDATE generation_jobs SET order_key = ?, updated_at = ? WHERE id = ?').run(
      orderKey,
      this.now().toISOString(),
      jobId
    )
    const job = toJob(this.requireRow(db, jobId))
    this.deps.emit({ projectId: row.project_id, job })
    this.wake(row.project_id)
    return { moved: true }
  }

  async recover(projectId: string): Promise<void> {
    const { db, projectPath } = this.deps.session.getOpenProjectContext(projectId)
    const rows = db
      .prepare(
        `SELECT * FROM generation_jobs WHERE state NOT IN ('succeeded','failed','cancelled') ORDER BY order_key, created_at, rowid`
      )
      .all<JobRow>()
    for (const row of rows) {
      if ((row.state === 'submitting' || row.state === 'cancelling') && !row.fal_request_id) {
        this.fail(
          db,
          row,
          new Error(
            'Submission outcome unknown after interruption; check the provider request history before generating again'
          )
        )
      } else if (row.state === 'cancelling') {
        await this.cancelRemote(db, row)
      }
    }
    for (const row of db
      .prepare(`SELECT * FROM generation_jobs WHERE state IN ('succeeded','failed','cancelled')`)
      .all<JobRow>()) {
      const metadata = parseJson<unknown>(row.provider_output_metadata, undefined)
      await rm(
        join(
          projectPath,
          'temp',
          `${row.id}${resultExtension(outputUrl(metadata) ?? '', row.media_kind)}`
        ),
        {
          force: true
        }
      )
      if (row.state === 'succeeded') await this.notifyCompletion(row)
    }
    this.wake(projectId)
  }

  /** Keep the project's database open until every local async write reaches a safe boundary. */
  async suspendAndDrain(projectId: string): Promise<void> {
    this.suspended.add(projectId)
    for (const [id, worker] of this.active) {
      if (worker.projectId === projectId) this.pollWake.get(id)?.()
    }
    await Promise.all([
      ...[...this.active.values()]
        .filter((worker) => worker.projectId === projectId)
        .map((worker) => worker.promise),
      ...[...this.cancellations.values()]
        .filter((worker) => worker.projectId === projectId)
        .map((worker) => worker.promise)
    ])
  }

  resume(projectId: string): void {
    this.suspended.delete(projectId)
    this.wake(projectId)
  }

  async shutdown(): Promise<void> {
    this.disposed = true
    for (const wake of this.pollWake.values()) wake()
    await Promise.all(
      [...this.active.values(), ...this.cancellations.values()].map((worker) => worker.promise)
    )
  }

  dispose(): void {
    this.disposed = true
    for (const wake of this.pollWake.values()) wake()
  }

  private waitForPoll(jobId: string, milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        this.pollWake.delete(jobId)
        resolve()
      }
      const timer = setTimeout(finish, milliseconds)
      this.pollWake.set(jobId, finish)
    })
  }

  private currentContextForJob(jobId: string): { db: Database; projectPath: string } {
    const projectId = this.deps.session.openProjectId()
    if (projectId) {
      const context = this.deps.session.getOpenProjectContext(projectId)
      if (context.db.prepare('SELECT 1 FROM generation_jobs WHERE id = ?').get(jobId))
        return context
    }
    throw new AppError('CONFLICT', 'The generation job is not in the open project session')
  }

  private wake(projectId: string): void {
    if (
      this.disposed ||
      this.suspended.has(projectId) ||
      this.deps.session.openProjectId() !== projectId
    )
      return
    if (this.scheduling) return
    this.scheduling = true
    queueMicrotask(() => {
      this.scheduling = false
      void this.schedule(projectId)
    })
  }

  private async schedule(projectId: string): Promise<void> {
    if (
      this.disposed ||
      this.suspended.has(projectId) ||
      this.deps.session.openProjectId() !== projectId
    )
      return
    const { db } = this.deps.session.getOpenProjectContext(projectId)
    const globalLimit = this.getConcurrency()
    const families = new Map(this.deps.catalog.listFamilies().map((family) => [family.id, family]))
    const activeFamilies = new Map<string, number>()
    for (const id of this.active.keys()) {
      const row = db
        .prepare('SELECT model_family_id FROM generation_jobs WHERE id = ?')
        .get<{ model_family_id: string }>(id)
      if (row)
        activeFamilies.set(row.model_family_id, (activeFamilies.get(row.model_family_id) ?? 0) + 1)
    }
    const placeholders = runnableStates.map(() => '?').join(',')
    const candidates = db
      .prepare(
        `SELECT * FROM generation_jobs WHERE state IN (${placeholders}) ORDER BY order_key, created_at, rowid`
      )
      .all<JobRow>(...runnableStates)
    for (const row of candidates) {
      if (this.active.size >= globalLimit) break
      if (this.active.has(row.id)) continue
      const familyLimit = Math.min(
        globalLimit,
        families.get(row.model_family_id)?.defaultConcurrency ?? globalLimit
      )
      if ((activeFamilies.get(row.model_family_id) ?? 0) >= familyLimit) continue
      activeFamilies.set(row.model_family_id, (activeFamilies.get(row.model_family_id) ?? 0) + 1)
      const promise = this.run(row.project_id, row.id).finally(() => {
        this.active.delete(row.id)
        const currentProjectId = this.deps.session.openProjectId()
        if (currentProjectId) this.wake(currentProjectId)
      })
      this.active.set(row.id, { projectId: row.project_id, promise })
    }
  }

  private async run(projectId: string, jobId: string): Promise<void> {
    const { db, projectPath } = this.deps.session.getOpenProjectContext(projectId)
    const halted = (): boolean =>
      this.disposed ||
      this.suspended.has(projectId) ||
      this.deps.session.openProjectId() !== projectId
    try {
      while (!halted()) {
        let row = this.requireRow(db, jobId)
        if (terminalStates.has(row.state) || row.state === 'cancelling') return
        if (row.state === 'draft') {
          row = this.transition(db, row, 'uploading-inputs', {
            started_at: row.started_at ?? this.now().toISOString()
          })
        }
        if (row.state === 'uploading-inputs') {
          const input = parseJson<Record<string, unknown>>(row.provider_input, {})
          const uploads = parseJson<DurableUpload[]>(row.uploads_json, [])
          for (const upload of uploads) {
            if (halted() || this.requireRow(db, jobId).state !== 'uploading-inputs') return
            if (!upload.uploadedUrl) {
              upload.uploadedUrl = await this.deps.adapter.uploadFile(upload.localPath)
              setPayloadPath(input, upload.payloadPath, upload.uploadedUrl)
              db.prepare(
                'UPDATE generation_jobs SET provider_input = ?, uploads_json = ?, updated_at = ? WHERE id = ?'
              ).run(JSON.stringify(input), JSON.stringify(uploads), this.now().toISOString(), jobId)
            }
          }
          const afterUploads = this.requireRow(db, jobId)
          if (halted() || afterUploads.state !== 'uploading-inputs') return
          row = this.transition(db, afterUploads, 'submitting')
        }
        if (row.state === 'submitting') {
          if (!row.fal_request_id) {
            let submitted: { requestId: string }
            try {
              submitted = await this.deps.adapter.submit(
                row.endpoint_id,
                parseJson<Record<string, unknown>>(row.provider_input, {})
              )
            } catch (error) {
              const definitive = Boolean(
                (error as { submissionRejected?: boolean })?.submissionRejected
              )
              const message = error instanceof Error ? error.message : String(error)
              this.fail(
                db,
                this.requireRow(db, jobId),
                new Error(
                  definitive
                    ? message
                    : `Submission outcome unknown: ${message}. Check provider request history before generating again`
                )
              )
              return
            }
            // The caller keeps this SQLite connection alive through suspendAndDrain.
            // Never discard an accepted request id merely because the UI is leaving.
            db.prepare(
              'UPDATE generation_jobs SET fal_request_id = ?, updated_at = ? WHERE id = ?'
            ).run(submitted.requestId, this.now().toISOString(), jobId)
            const afterSubmit = this.requireRow(db, jobId)
            if (afterSubmit.state === 'cancelling') {
              await this.cancelRemote(db, afterSubmit)
              return
            }
            if (halted()) return
            if (this.requireRow(db, jobId).state !== 'submitting') return
          }
          row = this.transition(db, this.requireRow(db, jobId), 'queued')
        }
        if (row.state === 'queued' || row.state === 'running') {
          let polls = 0
          while (!halted()) {
            row = this.requireRow(db, jobId)
            if (row.state !== 'queued' && row.state !== 'running') return
            if (!row.fal_request_id) throw new Error('Durable fal request ID is missing')
            const status = await this.deps.adapter.status(row.endpoint_id, row.fal_request_id)
            if (halted()) return
            const afterStatus = this.requireRow(db, jobId)
            if (afterStatus.state !== 'queued' && afterStatus.state !== 'running') return
            row = afterStatus
            const desired =
              status.phase === 'running'
                ? 'running'
                : status.phase === 'queued'
                  ? 'queued'
                  : 'downloading-result'
            if (desired !== row.state) {
              row = this.transition(db, row, desired, {
                progress_message: status.message ?? null
              })
            }
            if (desired === 'downloading-result') break
            polls += 1
            await this.waitForPoll(
              jobId,
              polls > 20 ? this.slowPollIntervalMs : this.pollIntervalMs
            )
          }
        }
        row = this.requireRow(db, jobId)
        if (row.state === 'downloading-result') {
          if (!row.fal_request_id) throw new Error('Durable fal request ID is missing')
          let metadata = parseJson<unknown>(row.provider_output_metadata, undefined)
          if (metadata === undefined) {
            metadata = await this.deps.adapter.result(row.endpoint_id, row.fal_request_id)
            if (halted() || this.requireRow(db, jobId).state !== 'downloading-result') return
            db.prepare(
              'UPDATE generation_jobs SET provider_output_metadata = ?, result_metadata = ?, updated_at = ? WHERE id = ?'
            ).run(
              JSON.stringify(metadata),
              JSON.stringify(metadata),
              this.now().toISOString(),
              jobId
            )
          }
          const url = outputUrl(metadata)
          if (!url) {
            throw markRemoteFailure(
              new AppError('IO_ERROR', 'fal result did not contain a supported output URL')
            )
          }
          const tempPath = join(
            projectPath,
            'temp',
            `${jobId}${resultExtension(url, row.media_kind)}`
          )
          await mkdir(join(projectPath, 'temp'), { recursive: true })
          await this.deps.adapter.download(url, tempPath)
          if (halted() || this.requireRow(db, jobId).state !== 'downloading-result') return
          row = this.transition(db, this.requireRow(db, jobId), 'ingesting-result', {
            completed_at: this.now().toISOString()
          })
        }
        if (row.state === 'ingesting-result') {
          const metadata = parseJson<Record<string, unknown>>(row.provider_output_metadata, {})
          const url = outputUrl(metadata) ?? ''
          const tempPath = join(
            projectPath,
            'temp',
            `${jobId}${resultExtension(url, row.media_kind)}`
          )
          let assetId = row.result_asset_id
          let revisionId: string | undefined
          if (assetId) {
            revisionId = db
              .prepare('SELECT active_revision_id FROM assets WHERE id = ?')
              .get<{ active_revision_id: string }>(assetId)?.active_revision_id
          } else {
            const provenanceRequest = parseJson<Record<string, unknown>>(row.provenance_json, {})
            const completedAt = row.completed_at ?? this.now().toISOString()
            const provenance: Record<string, unknown> = {
              jobId: row.id,
              falRequestId: row.fal_request_id ?? undefined,
              modelFamilyId: row.model_family_id,
              endpointId: row.endpoint_id,
              endpointSchemaFingerprint: row.endpoint_schema_fingerprint,
              ...provenanceRequest,
              providerInput: parseJson(row.provider_input, {}),
              providerOutputMetadata: metadata,
              startedAt: row.started_at ?? row.created_at,
              completedAt
            }
            const ingested = await this.deps.media.ingestGenerated(
              projectId,
              tempPath,
              row.display_name,
              provenance
            )
            if (halted()) return
            if (this.requireRow(db, jobId).state !== 'ingesting-result') {
              await this.deps.media.permanentlyDeleteAsset(projectId, ingested.asset.id)
              return
            }
            assetId = ingested.asset.id
            revisionId = ingested.revision.id
            db.prepare(
              'UPDATE generation_jobs SET result_asset_id = ?, updated_at = ? WHERE id = ?'
            ).run(assetId, this.now().toISOString(), jobId)
          }
          if (row.attach_to_slot && row.owner_type === 'clip' && row.owner_id && revisionId) {
            const timestamp = this.now().toISOString()
            db.transaction(() => {
              db.prepare(
                'UPDATE clip_slots SET active_asset_revision_id = ?, updated_at = ? WHERE id = ?'
              ).run(revisionId, timestamp, row.owner_id)
              if (row.media_kind === 'video') {
                let take = db
                  .prepare('SELECT id FROM clip_takes WHERE generation_job_id = ?')
                  .get<{ id: string }>(jobId)
                if (!take) {
                  take = { id: this.uuid() }
                  db.prepare(
                    'INSERT INTO clip_takes (id, clip_slot_id, asset_revision_id, generation_job_id, order_key, created_at) VALUES (?, ?, ?, ?, ?, ?)'
                  ).run(
                    take.id,
                    row.owner_id,
                    revisionId,
                    jobId,
                    `${timestamp}:${take.id}`,
                    timestamp
                  )
                }
                db.prepare('UPDATE clip_slots SET active_video_take_id = ? WHERE id = ?').run(
                  take.id,
                  row.owner_id
                )
              }
            })
          }
          await this.notifyCompletion(this.requireRow(db, jobId))
          const afterNotify = this.requireRow(db, jobId)
          if (halted() || afterNotify.state !== 'ingesting-result') {
            await rm(tempPath, { force: true })
            return
          }
          const succeeded = this.transition(db, afterNotify, 'succeeded', {
            completed_at: row.completed_at ?? this.now().toISOString(),
            progress_message: null
          })
          await this.notifyCompletion(succeeded)
          await rm(tempPath, { force: true })
          return
        }
      }
    } catch (error) {
      if (halted()) return
      const row = this.requireRow(db, jobId)
      if (!terminalStates.has(row.state) && row.state !== 'cancelling') this.fail(db, row, error)
    }
  }

  private fail(db: Database, row: JobRow, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    const remoteFailure = Boolean((error as { remoteFailure?: boolean } | null)?.remoteFailure)
    const timestamp = this.now().toISOString()
    db.prepare(
      `UPDATE generation_jobs SET state = 'failed', error = ?, error_message = ?,
       attempt = attempt + 1, resume_state = ?, fal_request_id = ?, provider_output_metadata = ?,
       result_metadata = ?, updated_at = ?, completed_at = ?
       WHERE id = ?`
    ).run(
      message,
      message,
      remoteFailure ? 'draft' : row.state,
      remoteFailure ? null : row.fal_request_id,
      remoteFailure ? null : row.provider_output_metadata,
      remoteFailure ? null : row.result_metadata,
      timestamp,
      timestamp,
      row.id
    )
    this.insertEvent(db, row.id, 'failed', 'state-transition', message, timestamp)
    const job = toJob(this.requireRow(db, row.id))
    this.deps.emit({ projectId: row.project_id, job })
    this.deps.logger.error('Generation job failed', { jobId: row.id, message })
  }

  private async notifyCompletion(row: JobRow): Promise<void> {
    const handler = this.completionHandlers.get(row.owner_type)
    if (!handler) return
    await handler({
      projectId: row.project_id,
      ownerType: row.owner_type,
      ownerId: row.owner_id || null,
      jobId: row.id,
      batchId: row.batch_id,
      state: row.state,
      capability: row.capability,
      familyId: row.model_family_id,
      provenance: parseJson<Record<string, unknown>>(row.provenance_json, {}),
      providerOutputMetadata: parseJson<Record<string, unknown>>(row.provider_output_metadata, {}),
      resultAssetId: row.result_asset_id
    })
  }

  private transition(
    db: Database,
    row: JobRow,
    state: GenerationJobState,
    fields: Partial<Record<'started_at' | 'completed_at' | 'progress_message', string | null>> = {}
  ): JobRow {
    if (terminalStates.has(row.state)) {
      throw new AppError('CONFLICT', `Generation job ${row.id} is already ${row.state}`)
    }
    const timestamp = this.now().toISOString()
    const next = {
      started_at: row.started_at,
      completed_at: row.completed_at,
      progress_message: row.progress_message,
      ...fields
    }
    db.transaction(() => {
      db.prepare(
        `UPDATE generation_jobs SET state = ?, started_at = ?, completed_at = ?,
         progress_message = ?, progress = NULL, updated_at = ? WHERE id = ?`
      ).run(state, next.started_at, next.completed_at, next.progress_message, timestamp, row.id)
      this.insertEvent(db, row.id, state, 'state-transition', next.progress_message, timestamp)
    })
    const updated = this.requireRow(db, row.id)
    this.deps.emit({ projectId: row.project_id, job: toJob(updated) })
    return updated
  }

  private insertEvent(
    db: Database,
    jobId: string,
    state: GenerationJobState,
    eventType: string,
    details: string | null,
    timestamp: string
  ): void {
    db.prepare(
      'INSERT INTO job_events (id, job_id, state, event_type, details, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(this.uuid(), jobId, state, eventType, details, timestamp)
  }

  private requireRow(db: Database, jobId: string): JobRow {
    const row = db.prepare('SELECT * FROM generation_jobs WHERE id = ?').get<JobRow>(jobId)
    if (!row) throw new AppError('NOT_FOUND', `Generation job ${jobId} was not found`)
    return row
  }
}
