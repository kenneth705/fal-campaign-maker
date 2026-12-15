import { createHash, randomUUID } from 'node:crypto'
import {
  constants, createReadStream, linkSync, lstatSync, mkdirSync, realpathSync, rmSync
} from 'node:fs'
import { copyFile, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from '../../db/driver'
import {
  BrandLibraryRepository,
  libraryAssetSchema,
  libraryProvenanceSchema,
  type Brand,
  type Product,
  type LibraryAsset,
  type LibraryAssetRevision,
  type LibraryAssetWithRevisions,
  type LibraryFilter,
  type LibraryProvenance,
  type LibraryRole
} from '../../repositories/brand-library'

export interface LibraryRevisionOptions {
  width?: number | null
  height?: number | null
  mime?: string
  provenance?: LibraryProvenance
}

export interface ImportLibraryAssetInput extends LibraryRevisionOptions {
  brandId: string
  productId?: string | null
  role: LibraryRole
  name: string
  alterationRule: string
  filePath: string
  provenance: LibraryProvenance
}

export interface ImportedLibraryAsset {
  asset: LibraryAsset
  revision: LibraryAssetRevision
}

const revisionOptionsSchema = z.object({
  width: z.number().int().positive().nullable().default(null),
  height: z.number().int().positive().nullable().default(null),
  mime: z.string().min(1).optional(),
  provenance: libraryProvenanceSchema.default({})
})

const mimeTypes: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  gif: 'image/gif', svg: 'image/svg+xml', avif: 'image/avif',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown',
  ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
  psd: 'image/vnd.adobe.photoshop', ai: 'application/postscript'
}

interface StagedFile {
  path: string
  sha256: string
  extension: string
  originalName: string
}

/** Copies originals before hashing, so a changing source cannot invalidate stored provenance. */
export class LibraryService {
  private readonly repo: BrandLibraryRepository
  private readonly root: string

  constructor(private readonly globalDb: Database, libraryRoot: string) {
    mkdirSync(libraryRoot, { recursive: true })
    this.root = realpathSync(libraryRoot)
    this.repo = new BrandLibraryRepository(globalDb)
  }

  ensureBrand(name: string): Brand {
    const normalized = z.string().trim().min(1).parse(name)
    return this.globalDb.transaction(() => {
      const existing = this.repo.findBrand(normalized)
      if (existing) return existing
      const brand = { id: randomUUID(), name: normalized, createdAt: new Date().toISOString() }
      this.repo.insertBrand(brand)
      return brand
    })
  }

  ensureProduct(brandId: string, name: string): Product {
    const normalized = z.string().trim().min(1).parse(name)
    return this.globalDb.transaction(() => {
      this.requireBrand(brandId)
      const existing = this.repo.findProduct(brandId, normalized)
      if (existing) return existing
      const product = { id: randomUUID(), brandId, name: normalized, createdAt: new Date().toISOString() }
      this.repo.insertProduct(product)
      return product
    })
  }

  async importAsset(input: ImportLibraryAssetInput): Promise<ImportedLibraryAsset> {
    const asset = libraryAssetSchema.parse({
      ...input,
      id: randomUUID(),
      productId: input.productId ?? null,
      createdAt: new Date().toISOString()
    })
    const options = revisionOptionsSchema.parse(input)
    this.requireOwner(asset.brandId, asset.productId)
    const staged = await this.stageFile(input.filePath)
    let adoptedPath: string | undefined
    try {
      return this.globalDb.transaction(() => {
        this.requireOwner(asset.brandId, asset.productId)
        const existing = this.repo.listAssets({ brandId: asset.brandId, productId: asset.productId })
          .find((candidate) => candidate.role === asset.role && candidate.name === asset.name &&
            candidate.revisions.some((revision) => revision.sha256 === staged.sha256))
        if (existing) {
          const { revisions, ...existingAsset } = existing
          return { asset: existingAsset, revision: revisions.find((r) => r.sha256 === staged.sha256)! }
        }
        this.repo.insertAsset(asset)
        const revision = this.makeRevision(asset.id, 1, staged, options)
        adoptedPath = this.adopt(staged.path, revision.relPath)
        this.repo.insertRevision(revision)
        return { asset, revision }
      })
    } catch (error) {
      if (adoptedPath) rmSync(adoptedPath, { force: true })
      throw error
    } finally {
      rmSync(staged.path, { force: true })
    }
  }

  async addRevision(
    assetId: string,
    filePath: string,
    options: LibraryRevisionOptions = {}
  ): Promise<LibraryAssetRevision> {
    this.requireAsset(assetId)
    const parsed = revisionOptionsSchema.parse(options)
    const staged = await this.stageFile(filePath)
    let adoptedPath: string | undefined
    try {
      return this.globalDb.transaction(() => {
        this.requireAsset(assetId)
        const existing = this.repo.findRevision(assetId, staged.sha256)
        if (existing) return existing
        const version = (this.repo.listRevisions(assetId).at(-1)?.version ?? 0) + 1
        const revision = this.makeRevision(assetId, version, staged, parsed)
        adoptedPath = this.adopt(staged.path, revision.relPath)
        this.repo.insertRevision(revision)
        return revision
      })
    } catch (error) {
      if (adoptedPath) rmSync(adoptedPath, { force: true })
      throw error
    } finally {
      rmSync(staged.path, { force: true })
    }
  }

  approveRevision(revisionId: string): LibraryAssetRevision {
    return this.globalDb.transaction(() => {
      this.repo.approveRevision(revisionId, new Date().toISOString())
      return this.getRevision(revisionId)
    })
  }

  listAssets(filter: LibraryFilter = {}): LibraryAssetWithRevisions[] {
    return this.repo.listAssets(filter)
  }

  getRevision(revisionId: string): LibraryAssetRevision {
    const revision = this.repo.getRevision(revisionId)
    if (!revision) throw new AppError('NOT_FOUND', `Library revision ${revisionId} not found`)
    return revision
  }

  revisionPath(revisionId: string): string {
    const revision = this.getRevision(revisionId)
    const path = this.containedPath(revision.relPath)
    // Resolve existing symlinks too; lexical containment alone is insufficient.
    const actual = realpathSync(path)
    this.containedPath(relative(this.root, actual))
    if (!lstatSync(actual).isFile()) throw new AppError('IO_ERROR', 'Library revision is not a file')
    return actual
  }

  private requireBrand(brandId: string): void {
    if (!this.repo.getBrand(brandId)) throw new AppError('NOT_FOUND', `Brand ${brandId} not found`)
  }

  private requireOwner(brandId: string, productId: string | null): void {
    this.requireBrand(brandId)
    if (productId === null) return
    const product = this.repo.getProduct(productId)
    if (!product) throw new AppError('NOT_FOUND', `Product ${productId} not found`)
    if (product.brandId !== brandId) throw new AppError('CONFLICT', 'Product belongs to another brand')
  }

  private requireAsset(assetId: string): LibraryAsset {
    const asset = this.repo.getAsset(assetId)
    if (!asset) throw new AppError('NOT_FOUND', `Library asset ${assetId} not found`)
    return asset
  }

  private containedPath(relPath: string): string {
    const path = resolve(this.root, relPath)
    const delta = relative(this.root, path)
    if (isAbsolute(relPath) || !delta || delta === '..' || delta.startsWith(`..${sep}`) || isAbsolute(delta)) {
      throw new AppError('UNAUTHORIZED_PATH', 'Library revision path must remain inside the library')
    }
    return path
  }

  private async stageFile(filePath: string): Promise<StagedFile> {
    const source = await stat(filePath)
    if (!source.isFile()) throw new AppError('INVALID_INPUT', 'Library imports require a regular file')
    const path = this.containedPath(`.import-${randomUUID()}.tmp`)
    const originalName = basename(filePath)
    const suffix = extname(originalName).slice(1).toLowerCase()
    const extension = /^[a-z0-9]{1,10}$/.test(suffix) ? suffix : 'bin'
    try {
      await copyFile(filePath, path, constants.COPYFILE_EXCL)
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(path)) hash.update(chunk)
      return { path, sha256: hash.digest('hex'), extension, originalName }
    } catch (error) {
      rmSync(path, { force: true })
      throw error
    }
  }

  private makeRevision(
    assetId: string,
    version: number,
    staged: StagedFile,
    options: z.infer<typeof revisionOptionsSchema>
  ): LibraryAssetRevision {
    return {
      id: randomUUID(), assetId, version, sha256: staged.sha256,
      relPath: `${assetId}/v${version}-${staged.sha256.slice(0, 8)}.${staged.extension}`,
      mime: options.mime ?? mimeTypes[staged.extension] ?? 'application/octet-stream',
      originalName: staged.originalName, width: options.width, height: options.height,
      approved: false, provenance: options.provenance, createdAt: new Date().toISOString()
    }
  }

  private adopt(stagedPath: string, relPath: string): string {
    const destination = this.containedPath(relPath)
    const folder = this.containedPath(relPath.split('/')[0]!)
    mkdirSync(folder, { recursive: true })
    if (lstatSync(folder).isSymbolicLink() || !lstatSync(folder).isDirectory()) {
      throw new AppError('UNAUTHORIZED_PATH', 'Library asset directory must not be a symlink')
    }
    // An exclusive hard link cannot overwrite an older revision, including orphaned files.
    linkSync(stagedPath, destination)
    return destination
  }
}
