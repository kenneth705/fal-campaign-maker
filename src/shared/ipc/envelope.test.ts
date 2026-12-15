import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AppError,
  IpcError,
  createInvokeHandler,
  normalizeError,
  unwrapEnvelope
} from './envelope'

const schema = {
  input: z.object({ name: z.string(), count: z.number().int().min(0) }),
  output: z.object({ greeting: z.string() })
}

describe('createInvokeHandler', () => {
  it('returns ok envelope for valid input and output', async () => {
    const handler = createInvokeHandler(schema, ({ name, count }) => ({
      greeting: `${name} x${count}`
    }))
    await expect(handler({ name: 'clip', count: 2 })).resolves.toEqual({
      ok: true,
      value: { greeting: 'clip x2' }
    })
  })

  it('rejects invalid input with INVALID_INPUT and never calls the handler', async () => {
    let called = false
    const handler = createInvokeHandler(schema, () => {
      called = true
      return { greeting: 'nope' }
    })
    const result = await handler({ name: 'clip', count: -1 })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_INPUT')
      expect(result.error.details).toBeDefined()
    }
    expect(called).toBe(false)
  })

  it('treats missing input as empty object (parameterless channels)', async () => {
    const empty = { input: z.object({}), output: z.object({ ok: z.boolean() }) }
    const handler = createInvokeHandler(empty, () => ({ ok: true }))
    await expect(handler(undefined)).resolves.toEqual({ ok: true, value: { ok: true } })
  })

  it('flags handler output that violates the schema as INVALID_OUTPUT', async () => {
    const handler = createInvokeHandler(schema, () => ({ greeting: 42 }) as never)
    const result = await handler({ name: 'clip', count: 1 })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INVALID_OUTPUT')
  })

  it('normalizes AppError with its code and details', async () => {
    const handler = createInvokeHandler(schema, () => {
      throw new AppError('UNAUTHORIZED_PATH', 'outside workspace', { path: '/etc' })
    })
    const result = await handler({ name: 'clip', count: 1 })
    expect(result).toEqual({
      ok: false,
      error: { code: 'UNAUTHORIZED_PATH', message: 'outside workspace', details: { path: '/etc' } }
    })
  })

  it('normalizes unknown errors to INTERNAL without leaking stacks', async () => {
    const handler = createInvokeHandler(schema, () => {
      throw new Error('boom')
    })
    const result = await handler({ name: 'clip', count: 1 })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('INTERNAL')
      expect(result.error.message).toBe('boom')
      expect(JSON.stringify(result.error)).not.toContain('at ')
    }
  })
})

describe('normalizeError', () => {
  it('handles non-Error throwables', () => {
    expect(normalizeError('plain string')).toEqual({ code: 'INTERNAL', message: 'plain string' })
  })
})

describe('unwrapEnvelope', () => {
  it('returns the value on ok', () => {
    expect(unwrapEnvelope({ ok: true, value: 7 })).toBe(7)
  })

  it('throws IpcError carrying code and details on failure', () => {
    try {
      unwrapEnvelope({
        ok: false,
        error: { code: 'NOT_FOUND', message: 'missing', details: { id: 'x' } }
      })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(IpcError)
      const ipcErr = err as IpcError
      expect(ipcErr.code).toBe('NOT_FOUND')
      expect(ipcErr.details).toEqual({ id: 'x' })
    }
  })

  // The field failure this pins: a >10k revision feedback surfaced only as
  // "Request failed validation" — no field, no reason — indistinguishable
  // from a broken payload. Validation errors must name what was invalid.
  it('folds validation details into the INVALID_INPUT message', () => {
    try {
      unwrapEnvelope({
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: 'Request failed validation',
          details: {
            errors: [],
            properties: {
              feedback: { errors: ['Too big: expected string to have <=10000 characters'] }
            }
          }
        }
      })
      expect.unreachable()
    } catch (err) {
      expect((err as IpcError).message).toBe(
        'Request failed validation — feedback: Too big: expected string to have <=10000 characters'
      )
    }
  })

  it('keeps non-validation messages untouched', () => {
    try {
      unwrapEnvelope({
        ok: false,
        error: { code: 'CONFLICT', message: 'busy', details: { errors: ['ignored'] } }
      })
      expect.unreachable()
    } catch (err) {
      expect((err as IpcError).message).toBe('busy')
    }
  })
})
