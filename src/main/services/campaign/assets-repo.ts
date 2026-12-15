/** Campaign semantic index over project media (migration 0042). */
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import type { Database } from '../../db/driver'

export const campaignAssetRowSchema = z.object({
  assetId: z.string(),
  campaignId: z.string(),
  role: z.string(),
  slot: z.string().nullable(),
  name: z.string(),
  source: z.enum(['import', 'library', 'generated']),
  libraryAssetId: z.string().nullable(),
  libraryRevisionId: z.string().nullable(),
  jobId: z.string().nullable(),
  meta: z.record(z.string(), z.unknown()),
  createdAt: z.string()
})
export type CampaignAssetRow = z.infer<typeof campaignAssetRowSchema>

interface Raw {
  asset_id: string
  campaign_id: string
  role: string
  slot: string | null
  name: string
  source: string
  library_asset_id: string | null
  library_revision_id: string | null
  job_id: string | null
  meta_json: string
  created_at: string
}

const toRow = (r: Raw): CampaignAssetRow =>
  campaignAssetRowSchema.parse({
    assetId: r.asset_id,
    campaignId: r.campaign_id,
    role: r.role,
    slot: r.slot,
    name: r.name,
    source: r.source,
    libraryAssetId: r.library_asset_id,
    libraryRevisionId: r.library_revision_id,
    jobId: r.job_id,
    meta: JSON.parse(r.meta_json) as unknown,
    createdAt: r.created_at
  })

export class CampaignAssetsRepository {
  constructor(private readonly db: Database) {}

  /** Idempotent on asset id (completion handlers can re-fire after restart). */
  upsert(row: Omit<CampaignAssetRow, 'createdAt' | 'meta'> & { meta?: Record<string, unknown> }): CampaignAssetRow {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO campaign_assets (asset_id, campaign_id, role, slot, name, source, library_asset_id, library_revision_id, job_id, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(asset_id) DO NOTHING`
      )
      .run(
        row.assetId,
        row.campaignId,
        row.role,
        row.slot,
        row.name,
        row.source,
        row.libraryAssetId,
        row.libraryRevisionId,
        row.jobId,
        JSON.stringify(row.meta ?? {}),
        now
      )
    return this.get(row.assetId)!
  }

  /**
   * Correct an asset's campaign role (user choice in the Brief pane). The
   * previous role is kept in an append-only `roleHistory` in meta, so the
   * change is auditable and reversible by choosing the old role again.
   */
  setRole(assetId: string, role: string, at = new Date().toISOString()): CampaignAssetRow {
    return this.db.transaction(() => {
      const row = this.get(assetId)
      if (!row) throw new Error(`Campaign asset ${assetId} not found`)
      if (row.role === role) return row
      const history = Array.isArray(row.meta['roleHistory']) ? (row.meta['roleHistory'] as unknown[]) : []
      const meta = { ...row.meta, roleHistory: [...history, { from: row.role, to: role, at }] }
      this.db.prepare('UPDATE campaign_assets SET role = ?, meta_json = ? WHERE asset_id = ?').run(role, JSON.stringify(meta), assetId)
      return this.get(assetId)!
    })
  }

  setMeta(assetId: string, meta: Record<string, unknown>): void {
    this.db.prepare('UPDATE campaign_assets SET meta_json = ? WHERE asset_id = ?').run(JSON.stringify(meta), assetId)
  }

  get(assetId: string): CampaignAssetRow | null {
    const raw = this.db.prepare('SELECT * FROM campaign_assets WHERE asset_id = ?').get<Raw>(assetId)
    return raw ? toRow(raw) : null
  }

  removalState(campaignId: string, kind: 'asset' | 'source'): Set<string> {
    const rows = this.db.prepare(`SELECT ref_id, action FROM campaign_asset_removals
      WHERE campaign_id = ? AND kind = ? ORDER BY rowid`).all<{ ref_id: string; action: string }>(campaignId, kind)
    const removed = new Set<string>()
    for (const row of rows) {
      if (row.action === 'remove') removed.add(row.ref_id)
      else removed.delete(row.ref_id)
    }
    return removed
  }

  recordAction(campaignId: string, kind: 'asset' | 'source', refId: string, action: 'remove' | 'restore'): void {
    this.db.prepare(`INSERT INTO campaign_asset_removals (id, campaign_id, kind, ref_id, action, at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(randomUUID(), campaignId, kind, refId, action, new Date().toISOString())
  }

  listAll(campaignId: string): CampaignAssetRow[] {
    return this.db
      .prepare('SELECT * FROM campaign_assets WHERE campaign_id = ? ORDER BY created_at, asset_id')
      .all<Raw>(campaignId)
      .map(toRow)
  }

  list(campaignId: string): CampaignAssetRow[] {
    const removed = this.removalState(campaignId, 'asset')
    return this.listAll(campaignId).filter((row) => !removed.has(row.assetId))
  }
}
