import { z } from 'zod'

// Every invoke channel resolves to this envelope; the preload bridge unwraps it.
// Handlers never reject across the IPC boundary — errors are normalized so the
// renderer always receives a typed, serializable failure (spec §11).

export const IPC_ERROR_CODES = [
  'INVALID_INPUT',
  'INVALID_OUTPUT',
  'NOT_FOUND',
  'CONFLICT',
  'UNAUTHORIZED_PATH',
  'CREDENTIAL_MISSING',
  'IO_ERROR',
  'INTERNAL'
] as const

export type IpcErrorCode = (typeof IPC_ERROR_CODES)[number]

export interface IpcErrorShape {
  code: IpcErrorCode
  message: string
  details?: unknown
}

export type IpcEnvelope<T> = { ok: true; value: T } | { ok: false; error: IpcErrorShape }

/** Thrown by main-process services to surface a specific error code to the renderer. */
export class AppError extends Error {
  readonly code: IpcErrorCode
  readonly details?: unknown

  constructor(code: IpcErrorCode, message: string, details?: unknown) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.details = details
  }
}

/** Thrown by the preload bridge in the renderer when an invoke fails. */
/** Flattens a z.treeifyError tree into "path: message" lines (depth-capped). */
function summarizeValidationTree(tree: unknown, path = '', depth = 0): string[] {
  if (!tree || typeof tree !== 'object' || depth > 5) return []
  const node = tree as { errors?: unknown[]; properties?: Record<string, unknown>; items?: unknown[] }
  const out: string[] = []
  if (Array.isArray(node.errors) && node.errors.length) {
    out.push(`${path || 'input'}: ${node.errors.map(String).join('; ')}`)
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const [key, child] of Object.entries(node.properties)) {
      out.push(...summarizeValidationTree(child, path ? `${path}.${key}` : key, depth + 1))
    }
  }
  if (Array.isArray(node.items)) {
    node.items.forEach((child, index) => {
      if (child) out.push(...summarizeValidationTree(child, `${path}[${index}]`, depth + 1))
    })
  }
  return out
}

export class IpcError extends Error {
  readonly code: IpcErrorCode
  readonly details?: unknown

  constructor(shape: IpcErrorShape) {
    // "Request failed validation" alone is undebuggable — every surface that
    // shows err.message must name the offending field, or a too-long paste
    // and a broken payload look identical to the user.
    const summary =
      shape.code === 'INVALID_INPUT' || shape.code === 'INVALID_OUTPUT'
        ? summarizeValidationTree(shape.details).slice(0, 3).join(' · ')
        : ''
    super(summary ? `${shape.message} — ${summary}` : shape.message)
    this.name = 'IpcError'
    this.code = shape.code
    this.details = shape.details
  }
}

export function normalizeError(err: unknown): IpcErrorShape {
  if (err instanceof AppError) {
    return { code: err.code, message: err.message, details: err.details }
  }
  if (err instanceof Error) {
    // Never leak stacks or non-message internals across the boundary.
    return { code: 'INTERNAL', message: err.message }
  }
  return { code: 'INTERNAL', message: String(err) }
}

export interface ChannelSchema {
  input: z.ZodType
  output: z.ZodType
}

/**
 * Wraps a raw handler with input validation, output validation, and error
 * normalization. Pure (no Electron imports) so contract tests run in plain Node.
 */
export function createInvokeHandler<In extends z.ZodType, Out extends z.ZodType>(
  schema: { input: In; output: Out },
  handler: (input: z.output<In>) => Promise<z.output<Out>> | z.output<Out>
): (rawInput: unknown) => Promise<IpcEnvelope<z.output<Out>>> {
  return async (rawInput) => {
    const parsedInput = schema.input.safeParse(rawInput ?? {})
    if (!parsedInput.success) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: 'Request failed validation',
          details: z.treeifyError(parsedInput.error)
        }
      }
    }
    try {
      const value = await handler(parsedInput.data)
      const parsedOutput = schema.output.safeParse(value)
      if (!parsedOutput.success) {
        return {
          ok: false,
          error: {
            code: 'INVALID_OUTPUT',
            message: 'Response failed validation',
            details: z.treeifyError(parsedOutput.error)
          }
        }
      }
      return { ok: true, value: parsedOutput.data }
    } catch (err) {
      return { ok: false, error: normalizeError(err) }
    }
  }
}

/** Renderer-side: unwrap an envelope, throwing IpcError on failure. */
export function unwrapEnvelope<T>(envelope: IpcEnvelope<T>): T {
  if (!envelope.ok) throw new IpcError(envelope.error)
  return envelope.value
}
