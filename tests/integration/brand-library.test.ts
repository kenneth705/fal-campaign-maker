import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { projectMigrations } from '@main/db/project'
import { runMigrations } from '@main/db/migrations'
import { BrandLibraryRepository } from '@main/repositories/brand-library'
import { LibraryService, type ImportLibraryAssetInput } from '@main/services/campaign/library'
import { CampaignStore } from '@main/services/campaign/store'

describe('Campaign brand library', () => {
  let root: string
  let libraryRoot: string
  let globalDb: Database
  let library: LibraryService
  let databases: Database[]

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'campaign-library-'))
    libraryRoot = join(root, 'library')
    globalDb = openDatabase(join(root, 'global.sqlite'))
    databases = [globalDb]
    runMigrations(globalDb, globalMigrations)
    library = new LibraryService(globalDb, libraryRoot)
  })

  afterEach(() => {
    for (const db of databases) db.close()
    rmSync(root, { recursive: true, force: true })
  })

  function source(name = 'logo.svg', bytes = '<svg>original logo</svg>'): string {
    const filePath = join(root, name)
    writeFileSync(filePath, bytes)
    return filePath
  }

  function input(overrides: Partial<ImportLibraryAssetInput> = {}): ImportLibraryAssetInput {
    return {
      brandId: library.ensureBrand('fal').id,
      role: 'logo', name: 'fal wordmark', alterationRule: 'exact — never regenerate',
      filePath: source(), width: 400, height: 100,
      provenance: { source: 'supplied', originalBrief: 'Use the supplied logo exactly' },
      ...overrides
    }
  }

  function campaign(projectId: string): { db: Database; store: CampaignStore; id: string } {
    const db = openDatabase(join(root, `${projectId}.sqlite`))
    databases.push(db)
    runMigrations(db, projectMigrations)
    const store = new CampaignStore(db)
    return { db, store, id: store.createCampaign({ projectId, name: projectId }).id }
  }

  it('ensures named brands and products and rejects products owned by another brand', async () => {
    const brand = library.ensureBrand(' fal ')
    expect(library.ensureBrand('fal')).toEqual(brand)
    const product = library.ensureProduct(brand.id, ' H3 Max ')
    expect(library.ensureProduct(brand.id, 'H3 Max')).toEqual(product)
    const other = library.ensureBrand('Other')
    expect(library.ensureProduct(other.id, 'H3 Max').id).not.toBe(product.id)
    expect(() => library.ensureProduct('missing', 'Anything')).toThrow(/not found/)
    await expect(library.importAsset(input({ brandId: other.id, productId: product.id })))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    expect(library.listAssets()).toEqual([])
  })

  it('A10: preserves bytes and immutable rows while campaigns independently pin library revisions', async () => {
    const args = input()
    const { asset, revision: first } = await library.importAsset(args)
    const firstPath = library.revisionPath(first.id)
    const originalBytes = readFileSync(firstPath)
    expect(first.sha256).toBe(createHash('sha256').update(originalBytes).digest('hex'))
    expect(first.relPath).toBe(`${asset.id}/v1-${first.sha256.slice(0, 8)}.svg`)
    const before = globalDb.prepare('SELECT * FROM library_asset_revisions WHERE id = ?').get(first.id)
    const one = campaign('campaign-one')
    one.store.setLibraryPins(one.id, { [asset.id]: first.id })

    const second = await library.addRevision(asset.id, source('logo-v2.svg', '<svg>new logo</svg>'), {
      width: 500, height: 100, provenance: { source: 'supplied revision' }
    })
    expect(second.version).toBe(2)
    expect(readFileSync(firstPath)).toEqual(originalBytes)
    expect(globalDb.prepare('SELECT * FROM library_asset_revisions WHERE id = ?').get(first.id)).toEqual(before)
    const two = campaign('campaign-two')
    two.store.setLibraryPins(two.id, { [asset.id]: first.id })
    two.store.setLibraryPins(two.id, { [asset.id]: second.id })
    expect(one.store.getCampaign('campaign-one')?.libraryPins).toEqual({ [asset.id]: first.id })
    expect(two.store.getCampaign('campaign-two')?.libraryPins).toEqual({ [asset.id]: second.id })
    expect(await library.importAsset(args)).toEqual({ asset, revision: first })
    expect(await library.addRevision(asset.id, args.filePath)).toEqual(first)
    expect(library.listAssets()).toHaveLength(1)
    expect(library.listAssets()[0]?.revisions).toHaveLength(2)

    for (const db of databases.splice(0)) db.close()
    globalDb = openDatabase(join(root, 'global.sqlite'))
    const reopenedProject = openDatabase(join(root, 'campaign-one.sqlite'))
    databases.push(globalDb, reopenedProject)
    library = new LibraryService(globalDb, libraryRoot)
    expect(library.getRevision(first.id)).toEqual(first)
    expect(readFileSync(library.revisionPath(first.id))).toEqual(originalBytes)
    expect(new CampaignStore(reopenedProject).getCampaign('campaign-one')?.libraryPins)
      .toEqual({ [asset.id]: first.id })
  })

  it('records exact human approvals without rewriting revision rows or approving future versions', async () => {
    const { asset, revision } = await library.importAsset(input())
    const before = globalDb.prepare('SELECT * FROM library_asset_revisions WHERE id = ?').get(revision.id)
    expect(library.approveRevision(revision.id).approved).toBe(true)
    expect(library.approveRevision(revision.id).approved).toBe(true)
    expect(globalDb.prepare('SELECT * FROM library_asset_revisions WHERE id = ?').get(revision.id)).toEqual(before)
    expect(globalDb.prepare('SELECT * FROM library_revision_approvals').all()).toHaveLength(1)
    const second = await library.addRevision(asset.id, source('v2.svg', 'v2'))
    expect(second.approved).toBe(false)
    expect(library.listAssets()[0]?.revisions.map((r) => r.approved)).toEqual([true, false])
    expect(() => globalDb.prepare('UPDATE library_asset_revisions SET mime = ? WHERE id = ?')
      .run('other', revision.id)).toThrow(/immutable/)
    expect(() => globalDb.prepare('DELETE FROM library_asset_revisions WHERE id = ?').run(revision.id))
      .toThrow(/immutable/)
    expect(() => library.approveRevision('missing')).toThrow(/not found/)
  })

  it('deduplicates concurrent same-asset revisions while preserving separate asset identities', async () => {
    const args = input()
    const first = await library.importAsset(args)
    const other = await library.importAsset({ ...args, name: 'Other logo' })
    expect(other.asset.id).not.toBe(first.asset.id)
    expect(other.revision.sha256).toBe(first.revision.sha256)
    const path = source('v2.svg', 'second version')
    const [a, b] = await Promise.all([
      library.addRevision(first.asset.id, path), library.addRevision(first.asset.id, path)
    ])
    expect(a).toEqual(b)
    expect(a.version).toBe(2)
    expect(library.listAssets().find((asset) => asset.id === first.asset.id)?.revisions).toHaveLength(2)
    expect(readdirSync(libraryRoot).filter((name) => name.startsWith('.import-'))).toEqual([])
  })

  it('filters brand-wide and product-specific assets without conflating their ownership', async () => {
    const args = input()
    const product = library.ensureProduct(args.brandId, 'H3')
    const global = await library.importAsset(args)
    const scoped = await library.importAsset({ ...args, productId: product.id })
    expect(library.listAssets({ brandId: args.brandId })).toHaveLength(2)
    expect(library.listAssets({ productId: null }).map((a) => a.id)).toEqual([global.asset.id])
    expect(library.listAssets({ productId: product.id }).map((a) => a.id)).toEqual([scoped.asset.id])
  })

  it('rolls back metadata and removes adopted and staged files when revision insertion fails', async () => {
    globalDb.exec(`CREATE TRIGGER reject_library_revision BEFORE INSERT ON library_asset_revisions
      BEGIN SELECT RAISE(ABORT, 'test insertion failure'); END`)
    await expect(library.importAsset(input())).rejects.toThrow('test insertion failure')
    expect(library.listAssets()).toEqual([])
    expect(globalDb.prepare('SELECT * FROM library_asset_revisions').all()).toEqual([])
    for (const folder of readdirSync(libraryRoot)) expect(readdirSync(join(libraryRoot, folder))).toEqual([])
  })

  it('preserves existing revision rows and files when adding a later revision fails', async () => {
    const { asset, revision } = await library.importAsset(input())
    const originalBytes = readFileSync(library.revisionPath(revision.id))
    const before = globalDb.prepare('SELECT * FROM library_asset_revisions').all()
    globalDb.exec(`CREATE TRIGGER reject_library_revision BEFORE INSERT ON library_asset_revisions
      BEGIN SELECT RAISE(ABORT, 'test insertion failure'); END`)
    await expect(library.addRevision(asset.id, source('v2.svg', 'changed logo')))
      .rejects.toThrow('test insertion failure')
    expect(globalDb.prepare('SELECT * FROM library_asset_revisions').all()).toEqual(before)
    expect(readFileSync(library.revisionPath(revision.id))).toEqual(originalBytes)
    expect(readdirSync(join(libraryRoot, asset.id))).toEqual([revision.relPath.split('/')[1]])
    expect(readdirSync(libraryRoot)).toEqual([asset.id])
  })

  it('rejects corrupt stored provenance instead of returning unchecked JSON', async () => {
    const { asset } = await library.importAsset(input())
    globalDb.prepare(`INSERT INTO library_asset_revisions
      (id, asset_id, version, sha256, rel_path, mime, original_name, provenance_json, created_at)
      VALUES ('corrupt', ?, 2, ?, 'bad.bin', 'application/octet-stream', 'bad.bin', '[]', 'now')`)
      .run(asset.id, 'a'.repeat(64))
    expect(() => library.getRevision('corrupt')).toThrow(/Corrupt library revision corrupt/)
  })

  it('rejects path traversal and symlinks outside the library root', async () => {
    const { asset, revision } = await library.importAsset(input())
    const repo = new BrandLibraryRepository(globalDb)
    repo.insertRevision({
      ...revision, id: 'unsafe', version: 2, sha256: 'b'.repeat(64), relPath: '../outside.svg'
    })
    expect(() => library.revisionPath('unsafe')).toThrow(/inside the library/)
    const storedPath = library.revisionPath(revision.id)
    unlinkSync(storedPath)
    symlinkSync(source('outside.svg', 'outside'), storedPath)
    expect(() => library.revisionPath(revision.id)).toThrow(/inside the library/)
    await expect(library.addRevision(asset.id, join(root, 'missing.svg'))).rejects.toThrow()
    expect(library.listAssets()[0]?.revisions).toHaveLength(2)
  })
})
