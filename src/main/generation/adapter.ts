import { createWriteStream } from 'node:fs'
import { copyFile, readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fal } from '@fal-ai/client'
import { AppError } from '@shared/ipc/envelope'
import type { MediaKind } from '@shared/domain/media'

export interface FalQueueAdapter {
  uploadFile(localPath: string): Promise<string>
  submit(endpointId: string, input: Record<string, unknown>): Promise<{ requestId: string }>
  status(
    endpointId: string,
    requestId: string
  ): Promise<{ phase: 'queued' | 'running' | 'completed'; message?: string }>
  result(endpointId: string, requestId: string): Promise<unknown>
  cancel(endpointId: string, requestId: string): Promise<void>
  download(url: string, destPath: string): Promise<void>
}

const mimeByExtension: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4'
}

interface FalValidationItem {
  loc?: unknown
  msg?: unknown
  type?: unknown
}

const MAX_FAL_DETAIL_LENGTH = 200

function safeFalErrorMessage(message: unknown): string | undefined {
  if (typeof message !== 'string' || !message.trim()) return undefined
  return message
    .trim()
    .replace(/(credential|authorization|api[-_ ]?key)(\s*[:=]\s*)\S+/gi, '$1$2[REDACTED]')
    .slice(0, MAX_FAL_DETAIL_LENGTH)
}

function validationItems(detail: unknown): FalValidationItem[] {
  if (Array.isArray(detail))
    return detail.filter((item): item is FalValidationItem => !!item && typeof item === 'object')
  if (detail && typeof detail === 'object') {
    const record = detail as Record<string, unknown>
    if (typeof record['msg'] === 'string') return [record]
  }
  return []
}

/** Formats fal/Pydantic validation details without including submitted values or credentials. */
export function formatFalValidationDetail(detail: unknown): string | undefined {
  const messages = validationItems(detail).flatMap((item) => {
    const safeMessage = safeFalErrorMessage(item.msg)
    if (!safeMessage) return []
    const loc = Array.isArray(item.loc) ? item.loc : []
    const tail = [...loc]
      .reverse()
      .find((part) => typeof part === 'string' || typeof part === 'number')
    return [`${tail !== undefined ? `${String(tail)}: ` : ''}${safeMessage}`]
  })
  if (messages.length > 0) return messages.join('; ')
  return safeFalErrorMessage(detail)
}

function summarizeValidationItem(item: FalValidationItem): Record<string, unknown> {
  const summary: Record<string, unknown> = {}
  if (Array.isArray(item.loc)) {
    summary['loc'] = item.loc
      .filter(
        (part): part is string | number => typeof part === 'string' || typeof part === 'number'
      )
      .map((part) => (typeof part === 'string' ? safeFalErrorMessage(part) : part))
      .filter((part): part is string | number => part !== undefined)
  }
  const message = safeFalErrorMessage(item.msg)
  if (message) summary['msg'] = message
  const type = safeFalErrorMessage(item.type)
  if (type) summary['type'] = type
  return summary
}

/** Reduces provider response bodies to bounded diagnostics safe to cross IPC and enter logs. */
export function summarizeFalErrorDetail(detail: unknown): unknown {
  const items = validationItems(detail)
  if (items.length > 0) return items.map(summarizeValidationItem)
  const text = safeFalErrorMessage(detail)
  if (text) return text
  if (Array.isArray(detail)) return { itemCount: detail.length }
  if (detail && typeof detail === 'object') {
    const fields = Object.keys(detail as Record<string, unknown>)
      .filter((key) => key !== 'input' && key !== 'ctx')
      .slice(0, 20)
    return { fields }
  }
  return detail === undefined ? undefined : String(detail).slice(0, MAX_FAL_DETAIL_LENGTH)
}

export function falErrorToAppError(error: unknown): AppError {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : {}
  const body = record['body']
  const detail =
    body && typeof body === 'object' && !Array.isArray(body) && 'detail' in body
      ? (body as Record<string, unknown>)['detail']
      : body
  const status = record['status'] ?? record['statusCode']
  const message =
    formatFalValidationDetail(detail) ??
    safeFalErrorMessage(record['message']) ??
    (error instanceof Error ? safeFalErrorMessage(error.message) : undefined) ??
    'fal request failed'
  return new AppError(status === 422 ? 'INVALID_INPUT' : 'IO_ERROR', message, {
    detail: summarizeFalErrorDetail(detail)
  })
}

const NON_TERMINAL_HTTP = new Set([401, 403, 408, 429])

/** True when fal answered definitively about THIS request: the stored
 *  request id is dead, so retry must reset to draft and resubmit. */
function requestFailedRemotely(error: unknown): boolean {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : {}
  const status = Number(record['status'] ?? record['statusCode'])
  return Number.isInteger(status) && status >= 400 && status < 500 && !NON_TERMINAL_HTTP.has(status)
}

export function markRemoteFailure<T extends Error>(error: T): T & { remoteFailure: true } {
  return Object.assign(error, { remoteFailure: true as const })
}

/** For errors from status()/result() — AFTER the request reached fal. */
export function falRequestErrorToAppError(error: unknown): AppError {
  const appError = falErrorToAppError(error)
  return requestFailedRemotely(error) ? markRemoteFailure(appError) : appError
}

/** Submission transport failures may follow acceptance; only a definite rejection is safe to resubmit. */
export function falSubmissionErrorToAppError(error: unknown): AppError {
  const converted = falErrorToAppError(error)
  const record = error as { status?: unknown; statusCode?: unknown }
  const status = Number(record?.status ?? record?.statusCode)
  if (status >= 400 && status < 500 && status !== 408)
    Object.assign(converted, { submissionRejected: true })
  return converted
}

export function createFalAdapter(getKey: () => string | undefined): FalQueueAdapter {
  const configure = (): void => {
    const credentials = getKey()?.trim()
    if (!credentials) throw new AppError('CREDENTIAL_MISSING', 'A fal API key is required')
    fal.config({ credentials })
  }

  return {
    async uploadFile(localPath) {
      configure()
      const bytes = await readFile(localPath)
      const blob = new Blob([bytes], {
        type: mimeByExtension[extname(localPath).toLowerCase()] ?? 'application/octet-stream'
      })
      return fal.storage.upload(blob)
    },
    async submit(endpointId, input) {
      try {
        configure()
      } catch (error) {
        throw Object.assign(error as Error, { submissionRejected: true })
      }
      try {
        const submitted = await fal.queue.submit(endpointId, { input })
        return { requestId: submitted.request_id }
      } catch (error) {
        throw falSubmissionErrorToAppError(error)
      }
    },
    async status(endpointId, requestId) {
      configure()
      try {
        const status = await fal.queue.status(endpointId, { requestId, logs: true })
        const message = ('logs' in status ? status.logs : undefined)?.at(-1)?.message
        if (status.status === 'COMPLETED')
          return { phase: 'completed', ...(message ? { message } : {}) }
        if (status.status === 'IN_PROGRESS')
          return { phase: 'running', ...(message ? { message } : {}) }
        return { phase: 'queued', ...(message ? { message } : {}) }
      } catch (error) {
        throw falRequestErrorToAppError(error)
      }
    },
    async result(endpointId, requestId) {
      configure()
      try {
        const response = await fal.queue.result(endpointId, { requestId })
        return response.data
      } catch (error) {
        throw falRequestErrorToAppError(error)
      }
    },
    async cancel(endpointId, requestId) {
      configure()
      try {
        await fal.queue.cancel(endpointId, { requestId })
      } catch (error) {
        throw falErrorToAppError(error)
      }
    },
    async download(url, destPath) {
      const response = await fetch(url)
      if (!response.ok || !response.body) {
        throw new AppError('IO_ERROR', `Result download returned status ${response.status}`)
      }
      await pipeline(
        Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
        createWriteStream(destPath, { flags: 'w' })
      )
    }
  }
}

export type FakeBehavior = 'succeed' | 'fail-remote' | 'hang'

export interface FakeAdapterOptions {
  pollsToComplete?: number
  behavior?: FakeBehavior | ((submitIndex: number) => FakeBehavior)
  fixtureFor: (kind: MediaKind) => string | Promise<string>
  /** Canned text output for vision/LLM endpoints (e.g. the image judge). */
  visionOutputFor?: (submitIndex: number, input: Record<string, unknown>) => string
}

interface FakeRequest {
  behavior: FakeBehavior
  polls: number
  cancelled: boolean
  kind: MediaKind
  visionOutput?: string
}

export interface FakeFalQueueAdapter extends FalQueueAdapter {
  readonly submitCount: number
  readonly uploadCount: number
  readonly cancelledRequestIds: readonly string[]
}

function kindForCapability(endpointId: string, input: Record<string, unknown>): MediaKind {
  const hint = `${endpointId} ${String(input['media_kind'] ?? '')}`.toLowerCase()
  if (/audio|music|speech|voice/.test(hint)) return 'audio'
  if (/image|flux|seedream|ideogram/.test(hint)) return 'image'
  return 'video'
}

export function createFakeAdapter(opts: FakeAdapterOptions): FakeFalQueueAdapter {
  const requests = new Map<string, FakeRequest>()
  const uploads = new Map<string, string>()
  const cancelled: string[] = []
  let submissions = 0
  let uploadCounter = 0
  const pollsToComplete = Math.max(1, opts.pollsToComplete ?? 3)

  return {
    get submitCount() {
      return submissions
    },
    get uploadCount() {
      return uploadCounter
    },
    get cancelledRequestIds() {
      return cancelled
    },
    async uploadFile(localPath) {
      uploadCounter += 1
      const existing = uploads.get(localPath)
      if (existing) return existing
      const url = `fake://upload/${uploadCounter}/${encodeURIComponent(localPath)}`
      uploads.set(localPath, url)
      return url
    },
    async submit(endpointId, input) {
      submissions += 1
      const requestId = `fake-request-${submissions}`
      const behavior =
        typeof opts.behavior === 'function'
          ? opts.behavior(submissions)
          : (opts.behavior ?? 'succeed')
      const request: FakeRequest = {
        behavior,
        polls: 0,
        cancelled: false,
        kind: kindForCapability(endpointId, input)
      }
      if (endpointId === 'openrouter/router/vision') {
        if (!opts.visionOutputFor) {
          throw new Error('Fake adapter received a vision request but has no visionOutputFor')
        }
        request.visionOutput = opts.visionOutputFor(submissions, input)
      }
      requests.set(requestId, request)
      return { requestId }
    },
    async status(_endpointId, requestId) {
      const request = requests.get(requestId)
      if (!request) throw new Error(`Unknown fake request ${requestId}`)
      if (request.cancelled) throw new Error('Fake request was cancelled')
      if (request.behavior === 'fail-remote') {
        throw falRequestErrorToAppError({
          status: 422,
          body: { detail: 'Fake remote generation failed' }
        })
      }
      request.polls += 1
      if (request.behavior === 'hang') return { phase: 'running', message: 'Fake job is hanging' }
      if (request.polls === 1) return { phase: 'queued', message: 'Waiting in fake queue' }
      if (request.polls < pollsToComplete) return { phase: 'running', message: 'Generating' }
      return { phase: 'completed', message: 'Complete' }
    },
    async result(_endpointId, requestId) {
      const request = requests.get(requestId)
      if (!request) throw new Error(`Unknown fake request ${requestId}`)
      if (request.visionOutput !== undefined) return { output: request.visionOutput }
      const url = `fake://result/${request.kind}/${requestId}`
      if (request.kind === 'image') return { images: [{ url }] }
      if (request.kind === 'audio') return { audio: { url } }
      return { video: { url } }
    },
    async cancel(_endpointId, requestId) {
      const request = requests.get(requestId)
      if (request) request.cancelled = true
      cancelled.push(requestId)
    },
    async download(url, destPath) {
      const match = /^fake:\/\/result\/(video|image|audio)\//.exec(url)
      if (!match) throw new Error(`Unsupported fake result URL ${url}`)
      const sourcePath = await opts.fixtureFor(match[1] as MediaKind)
      await copyFile(sourcePath, destPath)
    }
  }
}
