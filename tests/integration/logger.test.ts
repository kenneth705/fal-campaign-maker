import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createLogger } from '@main/services/logger'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'falmm-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('file logger', () => {
  it('writes UTC timestamped level lines and redacts credentials', () => {
    const dir = makeTempDir()
    const logger = createLogger({ dir })
    logger.info('provider configured with FAL_KEY=abc123', { falKey: 'super-secret', jobId: '42' })
    logger.flush()

    const content = readFileSync(logger.filePath, 'utf8')
    expect(content).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z INFO /)
    expect(content).toContain('[REDACTED]')
    expect(content).toContain('"falKey":"[REDACTED]"')
    expect(content).not.toContain('abc123')
    expect(content).not.toContain('super-secret')
  })

  it('rotates oversized logs and retains only the configured archives', () => {
    const dir = makeTempDir()
    mkdirSync(dir, { recursive: true })
    const logger = createLogger({ dir, name: 'test', maxBytes: 90, maxFiles: 2 })

    for (let index = 0; index < 8; index += 1) logger.info(`entry ${index} ${'x'.repeat(30)}`)

    expect(readdirSync(dir).sort()).toEqual(['test.1.log', 'test.2.log', 'test.log'])
    expect(readFileSync(join(dir, 'test.1.log'), 'utf8')).toContain('INFO')
  })
})
