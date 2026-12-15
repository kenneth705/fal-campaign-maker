import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { walkImportPaths } from './import-walk'

describe('walkImportPaths', () => {
  const temporaryRoots: string[] = []

  function fixture(): string {
    const root = mkdtempSync(join(tmpdir(), 'campaign-import-walk-'))
    temporaryRoots.push(root)
    return root
  }

  afterEach(() => {
    for (const root of temporaryRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('walks nested folders and skips symlinks, hidden files and system folders', () => {
    const root = fixture()
    const selected = join(root, 'selected')
    const nested = join(selected, 'product', 'photos')
    const outside = join(root, 'outside.png')
    mkdirSync(nested, { recursive: true })
    mkdirSync(join(selected, '.git'))
    mkdirSync(join(selected, 'node_modules'))
    writeFileSync(join(selected, 'logo.svg'), 'logo')
    writeFileSync(join(nested, 'front.png'), 'photo')
    writeFileSync(join(selected, '.DS_Store'), 'system')
    writeFileSync(join(selected, '.hidden.png'), 'hidden')
    writeFileSync(join(selected, '.git', 'config'), 'system')
    writeFileSync(join(selected, 'node_modules', 'module.js'), 'system')
    writeFileSync(outside, 'outside')
    symlinkSync(outside, join(selected, 'linked.png'))

    const result = walkImportPaths([selected])

    expect(result.files.map((file) => file.relPath)).toEqual([
      join('selected', 'logo.svg'),
      join('selected', 'product', 'photos', 'front.png')
    ])
    expect(result.files.every((file) => file.absPath.startsWith(realpathSync(selected)))).toBe(true)
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { path: join(selected, '.DS_Store'), reason: 'hidden/system file' },
        { path: join(selected, '.hidden.png'), reason: 'hidden/system file' },
        { path: join(selected, 'linked.png'), reason: 'symlink' },
        { path: join(selected, '.git'), reason: 'hidden/system file' },
        { path: join(selected, 'node_modules'), reason: 'hidden/system folder' }
      ])
    )
  })

  it('caps the batch and reports remaining files as skipped', () => {
    const root = fixture()
    for (const name of ['a.png', 'b.png', 'c.png']) writeFileSync(join(root, name), name)

    const result = walkImportPaths([root], { maxFiles: 2 })

    expect(result.files.map((file) => file.name)).toEqual(['a.png', 'b.png'])
    expect(result.skipped).toContainEqual({ path: join(root, 'c.png'), reason: 'limit' })
  })

  it('skips an explicitly selected system file', () => {
    const root = fixture()
    const systemFile = join(root, '.DS_Store')
    writeFileSync(systemFile, 'system')

    expect(walkImportPaths([systemFile])).toEqual({
      files: [],
      skipped: [{ path: systemFile, reason: 'hidden/system file' }]
    })
  })

  it('honors the directory depth limit', () => {
    const root = fixture()
    const nested = join(root, 'one', 'two')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, 'deep.png'), 'deep')

    const result = walkImportPaths([root], { maxDepth: 1 })

    expect(result.files).toEqual([])
    expect(result.skipped).toContainEqual({ path: nested, reason: 'depth' })
  })
})
