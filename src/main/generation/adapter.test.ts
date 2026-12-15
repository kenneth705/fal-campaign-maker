import { describe, expect, it } from 'vitest'
import {
  falErrorToAppError,
  falSubmissionErrorToAppError,
  falRequestErrorToAppError,
  formatFalValidationDetail,
  summarizeFalErrorDetail
} from './adapter'

describe('fal validation errors', () => {
  const detail = [
    { loc: ['body', 'image_urls'], msg: 'field required', type: 'missing' },
    {
      loc: ['body', 'duration'],
      msg: 'value is not a valid enumeration member',
      type: 'enum'
    }
  ]

  it('formats compact field-specific validation messages', () => {
    const unsafeDetail = detail.map((item) => ({
      ...item,
      input: { api_key: 'must-never-cross-ipc' },
      ctx: { submitted: 'private payload' }
    }))
    expect(formatFalValidationDetail(detail)).toBe(
      'image_urls: field required; duration: value is not a valid enumeration member'
    )
    expect(
      falErrorToAppError({ status: 422, body: { detail: unsafeDetail }, message: 'ignored' })
    ).toMatchObject({
      code: 'INVALID_INPUT',
      message: 'image_urls: field required; duration: value is not a valid enumeration member',
      details: { detail }
    })
    expect(JSON.stringify(summarizeFalErrorDetail(unsafeDetail))).not.toContain('input')
    expect(JSON.stringify(summarizeFalErrorDetail(unsafeDetail))).not.toContain('ctx')
  })

  it('sanitizes and truncates plain-string details', () => {
    const summary = summarizeFalErrorDetail(`api_key=fal-secret ${'x'.repeat(300)}`)
    expect(summary).toEqual(expect.any(String))
    expect((summary as string).length).toBeLessThanOrEqual(200)
    expect(summary).not.toContain('fal-secret')
    expect(formatFalValidationDetail(`api_key=fal-secret ${'x'.repeat(300)}`)).toBe(summary)
  })

  it('summarizes non-validation response bodies instead of attaching them raw', () => {
    const body = {
      error: 'provider exploded',
      input: { prompt: 'private' },
      ctx: { token: 'secret' }
    }
    const error = falErrorToAppError({ status: 500, body })

    expect(error.details).toEqual({ detail: { fields: ['error'] } })
    expect(error.details).not.toBe(body)
  })

  it('classifies non-422 and missing-body failures without exposing internals', () => {
    expect(falErrorToAppError({ status: 500, body: detail })).toMatchObject({
      code: 'IO_ERROR',
      message: 'image_urls: field required; duration: value is not a valid enumeration member'
    })
    expect(falErrorToAppError({ status: 503, message: 'Network unavailable' })).toMatchObject({
      code: 'IO_ERROR',
      message: 'Network unavailable',
      details: { detail: undefined }
    })
    expect(
      falErrorToAppError({ status: 500, message: 'api_key=fal-secret-value rejected' }).message
    ).not.toContain('fal-secret-value')
  })
})

describe('fal request errors', () => {
  it.each([422, 404])('marks terminal HTTP status %s as a remote failure', (status) => {
    const error = falRequestErrorToAppError({ status, message: 'Request failed remotely' })

    expect(error).toMatchObject({
      code: status === 422 ? 'INVALID_INPUT' : 'IO_ERROR',
      message: 'Request failed remotely',
      remoteFailure: true
    })
  })

  it.each([429, 401, 403, 408, 500])('does not mark retryable HTTP status %s', (status) => {
    const error = falRequestErrorToAppError({ status, message: 'Request may be retried' })

    expect(error).toMatchObject({
      code: 'IO_ERROR',
      message: 'Request may be retried'
    })
    expect((error as AppErrorWithRemoteFailure).remoteFailure).toBeUndefined()
  })

  it('preserves a status-less network error without marking it', () => {
    const error = falRequestErrorToAppError(new TypeError('Network unavailable'))

    expect(error).toMatchObject({ code: 'IO_ERROR', message: 'Network unavailable' })
    expect((error as AppErrorWithRemoteFailure).remoteFailure).toBeUndefined()
  })
})

interface AppErrorWithRemoteFailure {
  remoteFailure?: boolean
}

describe('submission certainty', () => {
  it.each([400, 401, 403, 422, 429])('marks HTTP %s as a definite rejection', (status) => {
    expect(falSubmissionErrorToAppError({ status, message: 'Rejected' })).toMatchObject({
      submissionRejected: true
    })
  })
  it.each([408, 500, 502, undefined])(
    'does not claim HTTP %s was rejected before acceptance',
    (status) => {
      expect(
        falSubmissionErrorToAppError({ status, message: 'Connection lost' })
      ).not.toHaveProperty('submissionRejected')
    }
  )
})
