// @vitest-environment node
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { resolveLegacyReference } from '../../tools/production/legacy-reference'

let root: string, work: string, source: string, manifestPath: string
let data: {
  projects: Array<{
    projectId: string
    source: string
    work: string
    files: Array<{ path: string; bytes: number; sha256: string }>
  }>
}
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'legacy-reference-'))
  work = join(root, 'work')
  source = join(root, 'original-never-created')
  mkdirSync(join(work, 'media'), { recursive: true })
  writeFileSync(join(work, 'media/ref.png'), 'copied pixels')
  manifestPath = join(root, 'manifest.json')
  data = {
    projects: [
      {
        projectId: 'project',
        source,
        work,
        files: [{ path: 'media/ref.png', bytes: 13, sha256: digest('copied pixels') }]
      }
    ]
  }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
function input() {
  writeFileSync(manifestPath, JSON.stringify(data))
  return {
    projectId: 'project',
    projectPath: work,
    localPath: join(source, 'media/ref.png'),
    manifest: { path: manifestPath, sha256: digest(readFileSync(manifestPath)) }
  }
}
it('resolves and verifies only workcopy bytes even when the original source does not exist', () => {
  expect(resolveLegacyReference(input())).toMatchObject({
    relativePath: 'media/ref.png',
    bytes: 13,
    sha256: digest('copied pixels')
  })
})
it.each([
  'hash',
  'project',
  'work',
  'outside',
  'unlisted',
  'duplicate',
  'bytes',
  'missing',
  'symlink'
])('rejects unsafe %s evidence', (mode) => {
  if (mode === 'project') data.projects[0]!.projectId = 'other'
  if (mode === 'work') data.projects[0]!.work = root
  if (mode === 'unlisted') data.projects[0]!.files = []
  if (mode === 'duplicate') data.projects[0]!.files.push({ ...data.projects[0]!.files[0]! })
  const value = input()
  if (mode === 'hash') writeFileSync(manifestPath, '{}')
  if (mode === 'outside') value.localPath = join(source, '..', 'outside.png')
  if (mode === 'bytes') writeFileSync(join(work, 'media/ref.png'), 'changed bytes')
  if (mode === 'missing') rmSync(join(work, 'media/ref.png'))
  if (mode === 'symlink') {
    const outside = join(root, 'outside.png')
    writeFileSync(outside, 'copied pixels')
    rmSync(join(work, 'media/ref.png'))
    symlinkSync(outside, join(work, 'media/ref.png'))
  }
  expect(() => resolveLegacyReference(value)).toThrow()
})
