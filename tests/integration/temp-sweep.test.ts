import {
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sweepTempDirs } from '@main/services/temp-sweep'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'falmm-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('startup temp sweep', () => {
  it('removes old entries, keeps fresh entries, and skips missing directories', () => {
    const root = makeTempDir()
    const temp = join(root, 'temp')
    mkdirSync(temp)
    const oldFile = join(temp, 'old.part')
    const oldDir = join(temp, 'old-download')
    const freshFile = join(temp, 'fresh.part')
    writeFileSync(oldFile, 'old')
    mkdirSync(oldDir)
    writeFileSync(join(oldDir, 'chunk'), 'old')
    writeFileSync(freshFile, 'fresh')

    const now = Date.now()
    const oldTime = new Date(now - 2_000)
    utimesSync(oldFile, oldTime, oldTime)
    utimesSync(oldDir, oldTime, oldTime)

    const result = sweepTempDirs([temp, join(root, 'missing')], { olderThanMs: 1_000, now })

    expect(result.removed.sort()).toEqual([oldDir, oldFile].sort())
    expect(existsSync(oldFile)).toBe(false)
    expect(existsSync(oldDir)).toBe(false)
    expect(existsSync(freshFile)).toBe(true)
  })

  it('removes an old symlink without following its target', () => {
    const root = makeTempDir()
    const temp = join(root, 'temp')
    const outside = join(root, 'outside')
    mkdirSync(temp)
    mkdirSync(outside)
    const target = join(outside, 'keep.txt')
    const link = join(temp, 'old-link')
    writeFileSync(target, 'keep')
    symlinkSync(outside, link)

    const now = Date.now()
    const oldTime = new Date(now - 2_000)
    lutimesSync(link, oldTime, oldTime)
    sweepTempDirs([temp], { olderThanMs: 1_000, now })

    expect(existsSync(link)).toBe(false)
    expect(existsSync(target)).toBe(true)
  })
})
