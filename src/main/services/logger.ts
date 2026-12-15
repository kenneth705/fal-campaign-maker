import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void
  info(msg: string, fields?: Record<string, unknown>): void
  warn(msg: string, fields?: Record<string, unknown>): void
  error(msg: string, fields?: Record<string, unknown>): void
  flush(): void
  readonly filePath: string
}

const sensitiveKey = /key|token|secret|credential|authorization/i

function scrubString(value: string): string {
  return value
    .replace(/fal[-_]?key[^=]*=\S+/gi, '[REDACTED]')
    .replace(/\bKey\s+[A-Za-z0-9+/_=-]+/gi, 'Key [REDACTED]')
}

function redact(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return scrubString(value)
  if (typeof value === 'bigint') return value.toString()
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)

  if (Array.isArray(value)) return value.map((item) => redact(item, seen))

  const output: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    output[key] = sensitiveKey.test(key) ? '[REDACTED]' : redact(item, seen)
  }
  return output
}

export function createLogger(opts: {
  dir: string
  name?: string
  maxBytes?: number
  maxFiles?: number
}): Logger {
  const name = opts.name ?? 'app'
  const maxBytes = Math.max(1, opts.maxBytes ?? 5 * 1024 * 1024)
  const maxFiles = Math.max(1, Math.floor(opts.maxFiles ?? 5))
  const filePath = join(opts.dir, `${name}.log`)
  mkdirSync(opts.dir, { recursive: true })

  const rotate = (): void => {
    rmSync(join(opts.dir, `${name}.${maxFiles}.log`), { force: true })
    for (let index = maxFiles - 1; index >= 1; index -= 1) {
      const source = join(opts.dir, `${name}.${index}.log`)
      if (existsSync(source)) renameSync(source, join(opts.dir, `${name}.${index + 1}.log`))
    }
    if (existsSync(filePath)) renameSync(filePath, join(opts.dir, `${name}.1.log`))
  }

  const write = (level: LogLevel, msg: string, fields?: Record<string, unknown>): void => {
    const serializedFields = fields ? ` ${JSON.stringify(redact(fields))}` : ''
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${scrubString(msg)}${serializedFields}\n`
    if (existsSync(filePath) && statSync(filePath).size + Buffer.byteLength(line) > maxBytes)
      rotate()
    appendFileSync(filePath, line, 'utf8')
  }

  return {
    filePath,
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
    flush: () => undefined
  }
}
