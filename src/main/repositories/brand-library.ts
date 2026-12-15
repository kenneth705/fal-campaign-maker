import { z } from 'zod'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from '../db/driver'

const id = z.string().min(1)
const name = z.string().trim().min(1)
export const libraryRoleSchema = z.enum([
  'logo', 'product', 'character', 'background', 'ornament', 'audio', 'reference', 'font', 'guide'
])
export const libraryProvenanceSchema = z.record(z.string(), z.json())
const brandSchema = z.object({ id, name, createdAt: z.string() })
const productSchema = brandSchema.extend({ brandId: id })
export const libraryAssetSchema = z.object({
  id,
  brandId: id,
  productId: id.nullable(),
  role: libraryRoleSchema,
  name,
  alterationRule: z.string(),
  createdAt: z.string()
})
export const libraryRevisionSchema = z.object({
  id,
  assetId: id,
  version: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  relPath: z.string().min(1),
  mime: z.string().min(1),
  originalName: z.string().min(1),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  approved: z.boolean(),
  provenance: libraryProvenanceSchema,
  createdAt: z.string()
})

export type Brand = z.infer<typeof brandSchema>
export type Product = z.infer<typeof productSchema>
export type LibraryRole = z.infer<typeof libraryRoleSchema>
export type LibraryProvenance = z.infer<typeof libraryProvenanceSchema>
export type LibraryAsset = z.infer<typeof libraryAssetSchema>
export type LibraryAssetRevision = z.infer<typeof libraryRevisionSchema>
export type LibraryAssetWithRevisions = LibraryAsset & { revisions: LibraryAssetRevision[] }
export interface LibraryFilter {
  brandId?: string
  productId?: string | null
}

const assetColumns = `id, brand_id AS brandId, product_id AS productId, role, name,
  alteration_rule AS alterationRule, created_at AS createdAt`
const revisionColumns = `r.id, r.asset_id AS assetId, r.version, r.sha256,
  r.rel_path AS relPath, r.mime, r.original_name AS originalName, r.width, r.height,
  (r.approved = 1 OR EXISTS(SELECT 1 FROM library_revision_approvals a WHERE a.revision_id = r.id)) AS approved,
  r.provenance_json AS provenanceJson, r.created_at AS createdAt`

function read<T>(schema: z.ZodType<T>, row: unknown, label: string): T {
  const parsed = schema.safeParse(row)
  if (!parsed.success) {
    throw new AppError('INTERNAL', `Corrupt ${label}: ${parsed.error.message}`)
  }
  return parsed.data
}

function readRevision(row: Record<string, unknown>): LibraryAssetRevision {
  let provenance: unknown
  try {
    provenance = JSON.parse(String(row.provenanceJson))
  } catch {
    throw new AppError('INTERNAL', `Corrupt library revision ${String(row.id)}: invalid provenance JSON`)
  }
  return read(libraryRevisionSchema, { ...row, approved: row.approved === 1, provenance },
    `library revision ${String(row.id)}`)
}

/** SQL ownership and parsing live here; filesystem adoption belongs to the service. */
export class BrandLibraryRepository {
  constructor(private readonly db: Database) {}

  getBrand(brandId: string): Brand | null {
    const row = this.db.prepare('SELECT id, name, created_at AS createdAt FROM brands WHERE id = ?')
      .get(brandId)
    return row ? read(brandSchema, row, `brand ${brandId}`) : null
  }

  findBrand(brandName: string): Brand | null {
    const row = this.db.prepare('SELECT id, name, created_at AS createdAt FROM brands WHERE name = ?')
      .get(brandName)
    return row ? read(brandSchema, row, `brand ${brandName}`) : null
  }

  insertBrand(brand: Brand): void {
    const b = brandSchema.parse(brand)
    this.db.prepare('INSERT INTO brands (id, name, created_at) VALUES (?, ?, ?)')
      .run(b.id, b.name, b.createdAt)
  }

  getProduct(productId: string): Product | null {
    const row = this.db.prepare('SELECT id, brand_id AS brandId, name, created_at AS createdAt FROM products WHERE id = ?')
      .get(productId)
    return row ? read(productSchema, row, `product ${productId}`) : null
  }

  findProduct(brandId: string, productName: string): Product | null {
    const row = this.db.prepare('SELECT id, brand_id AS brandId, name, created_at AS createdAt FROM products WHERE brand_id = ? AND name = ?')
      .get(brandId, productName)
    return row ? read(productSchema, row, `product ${productName}`) : null
  }

  insertProduct(product: Product): void {
    const p = productSchema.parse(product)
    this.db.prepare('INSERT INTO products (id, brand_id, name, created_at) VALUES (?, ?, ?, ?)')
      .run(p.id, p.brandId, p.name, p.createdAt)
  }

  getAsset(assetId: string): LibraryAsset | null {
    const row = this.db.prepare(`SELECT ${assetColumns} FROM library_assets WHERE id = ?`).get(assetId)
    return row ? read(libraryAssetSchema, row, `library asset ${assetId}`) : null
  }

  insertAsset(asset: LibraryAsset): void {
    const a = libraryAssetSchema.parse(asset)
    this.db.prepare(`INSERT INTO library_assets
      (id, brand_id, product_id, role, name, alteration_rule, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(a.id, a.brandId, a.productId, a.role, a.name, a.alterationRule, a.createdAt)
  }

  listAssets(filter: LibraryFilter = {}): LibraryAssetWithRevisions[] {
    const clauses: string[] = []
    const params: unknown[] = []
    if (filter.brandId !== undefined) {
      clauses.push('brand_id = ?')
      params.push(filter.brandId)
    }
    if (filter.productId !== undefined) {
      clauses.push('product_id IS ?')
      params.push(filter.productId)
    }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
    return this.db.prepare(`SELECT ${assetColumns} FROM library_assets${where} ORDER BY created_at, id`)
      .all(...params).map((row) => {
        const asset = read(libraryAssetSchema, row, `library asset ${String(row.id)}`)
        return { ...asset, revisions: this.listRevisions(asset.id) }
      })
  }

  getRevision(revisionId: string): LibraryAssetRevision | null {
    const row = this.db.prepare(`SELECT ${revisionColumns} FROM library_asset_revisions r WHERE r.id = ?`)
      .get(revisionId)
    return row ? readRevision(row) : null
  }

  findRevision(assetId: string, sha256: string): LibraryAssetRevision | null {
    const row = this.db.prepare(`SELECT ${revisionColumns} FROM library_asset_revisions r WHERE r.asset_id = ? AND r.sha256 = ?`)
      .get(assetId, sha256)
    return row ? readRevision(row) : null
  }

  listRevisions(assetId: string): LibraryAssetRevision[] {
    return this.db.prepare(`SELECT ${revisionColumns} FROM library_asset_revisions r WHERE r.asset_id = ? ORDER BY r.version`)
      .all(assetId).map(readRevision)
  }

  insertRevision(revision: LibraryAssetRevision): void {
    const r = libraryRevisionSchema.parse(revision)
    if (r.approved) throw new AppError('INVALID_INPUT', 'Approval must be recorded explicitly')
    this.db.prepare(`INSERT INTO library_asset_revisions
      (id, asset_id, version, sha256, rel_path, mime, original_name, width, height, approved, provenance_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
      .run(r.id, r.assetId, r.version, r.sha256, r.relPath, r.mime, r.originalName,
        r.width, r.height, JSON.stringify(r.provenance), r.createdAt)
  }

  approveRevision(revisionId: string, at: string): void {
    if (!this.getRevision(revisionId)) {
      throw new AppError('NOT_FOUND', `Library revision ${revisionId} not found`)
    }
    this.db.prepare(`INSERT INTO library_revision_approvals (revision_id, approved_at, approved_by)
      VALUES (?, ?, 'human') ON CONFLICT(revision_id) DO NOTHING`).run(revisionId, at)
  }
}
