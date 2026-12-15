import { z } from 'zod'
import { AppError } from '@shared/ipc/envelope'
import {
  approvalSchema,
  campaignBriefSchema,
  campaignMessageSchema,
  campaignStageSchema,
  changeSetSchema,
  conceptSchema,
  type Approval,
  type CampaignMessage,
  type ChangeSet,
  type Concept
} from '@shared/campaign/domain'
import {
  canonicalJson,
  compositionSchema,
  contentHash,
  type CampaignComposition
} from '@shared/campaign/composition'
import { deliverableSchema, type Deliverable } from '@shared/campaign/deliverables'
import type { Database } from '../db/driver'

export const libraryPinsSchema = z.record(z.string().min(1), z.string().min(1))
export const campaignSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1),
  brandId: z.string().nullable(),
  productId: z.string().nullable(),
  stage: campaignStageSchema,
  brief: campaignBriefSchema,
  revision: z.number().int().nonnegative(),
  libraryPins: libraryPinsSchema,
  placementCatalogVersion: z.string().min(1),
  createdAt: z.string(),
  updatedAt: z.string()
})
export type Campaign = z.infer<typeof campaignSchema>

export const relativePathSchema = z.string().min(1).refine(
  (path) => !path.startsWith('/') && !path.includes('\\') && !path.includes(':') &&
    !path.includes('\0') && path.split('/').every((part) => part !== '..' && part !== '.' && part !== ''),
  'Expected a relative store path without traversal'
)
export const campaignExportSchema = z.object({
  id: z.string().min(1),
  campaignId: z.string().min(1),
  status: z.enum(['staging', 'complete', 'failed', 'cancelled']),
  manifest: z.json().nullable(),
  relPath: relativePathSchema.nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable()
})
export type CampaignExport = z.infer<typeof campaignExportSchema>

export const sourceAttachmentSchema = z.object({
  id: z.string().min(1),
  campaignId: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  originalName: z.string().min(1),
  mime: z.string().min(1),
  relPath: relativePathSchema,
  ownerScope: z.enum(['brand', 'product', 'campaign']),
  derivedAssetId: z.string().nullable().default(null),
  derivedText: z.string().nullable().default(null),
  libraryAssetId: z.string().nullable().default(null),
  createdAt: z.string()
})
export type SourceAttachment = z.infer<typeof sourceAttachmentSchema>

export const jobLinkSchema = z.object({
  jobId: z.string().min(1),
  campaignId: z.string().min(1),
  purpose: z.string().min(1),
  target: z.json(),
  createdAt: z.string()
})
export type CampaignJobLink = z.infer<typeof jobLinkSchema>

export interface DocumentRevision {
  doc: CampaignComposition
  revision: number
  contentHash: string
  changeSetId: string | null
  createdAt: string
}
interface BodyRow { body_json: string }
interface StatusRow extends BodyRow { status: string }
interface RevisionRow extends BodyRow {
  document_id: string
  deliverable_id: string
  revision: number
  content_hash: string
  change_set_id: string | null
  created_at: string
}

/** Bad persisted JSON must be reported as corruption, not a fresh default. */
function readStored<T>(label: string, read: () => T): T {
  try {
    return read()
  } catch (error) {
    throw new AppError('IO_ERROR', `Corrupt campaign data: ${label}`, {
      cause: error instanceof Error ? error.message : String(error)
    })
  }
}

export class CampaignRepository {
  constructor(private readonly db: Database) {}

  getCampaign(projectId: string): Campaign | null {
    return this.readCampaign('project_id', projectId)
  }

  getCampaignById(id: string): Campaign | null {
    return this.readCampaign('id', id)
  }

  private readCampaign(column: 'id' | 'project_id', id: string): Campaign | null {
    const row = this.db.prepare(`SELECT id, project_id AS projectId, name,
      brand_id AS brandId, product_id AS productId, stage, brief_json, revision,
      library_pins_json, placement_catalog_version AS placementCatalogVersion,
      created_at AS createdAt, updated_at AS updatedAt FROM campaigns WHERE ${column} = ?`)
      .get<Record<string, unknown> & { brief_json: string; library_pins_json: string }>(id)
    return row ? readStored(`campaign ${id}`, () => campaignSchema.parse({
      ...row, brief: JSON.parse(row.brief_json), libraryPins: JSON.parse(row.library_pins_json)
    })) : null
  }

  insertCampaign(c: Campaign): void {
    const value = campaignSchema.parse(c)
    this.db.prepare(`INSERT INTO campaigns
      (id, project_id, name, brand_id, product_id, stage, brief_json, revision,
       library_pins_json, placement_catalog_version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(value.id, value.projectId, value.name, value.brandId, value.productId, value.stage,
        canonicalJson(value.brief), value.revision, canonicalJson(value.libraryPins),
        value.placementCatalogVersion, value.createdAt, value.updatedAt)
  }

  updateBrief(id: string, brief: Campaign['brief'], expected: number, at: string): boolean {
    return this.db.prepare(`UPDATE campaigns SET brief_json = ?, revision = revision + 1,
      updated_at = ? WHERE id = ? AND revision = ?`)
      .run(canonicalJson(campaignBriefSchema.parse(brief)), at, id, expected).changes === 1
  }

  setStage(id: string, stage: Campaign['stage'], at: string): void {
    this.db.prepare('UPDATE campaigns SET stage = ?, updated_at = ? WHERE id = ?')
      .run(campaignStageSchema.parse(stage), at, id)
  }

  setLibraryPins(id: string, pins: Campaign['libraryPins'], at: string): void {
    this.db.prepare('UPDATE campaigns SET library_pins_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(libraryPinsSchema.parse(pins)), at, id)
  }

  setPlacementCatalogVersion(id: string, version: string, at: string): void {
    this.db.prepare('UPDATE campaigns SET placement_catalog_version = ?, updated_at = ? WHERE id = ?')
      .run(z.string().min(1).parse(version), at, id)
  }

  appendMessage(campaignId: string, message: CampaignMessage): void {
    const m = campaignMessageSchema.parse(message)
    this.db.prepare(`INSERT INTO campaign_messages (id, campaign_id, seq, role, text, meta_json, at)
      SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ? FROM campaign_messages WHERE campaign_id = ?`)
      .run(m.id, campaignId, m.role, m.text, canonicalJson(m.meta), m.at, campaignId)
  }

  listMessages(campaignId: string): CampaignMessage[] {
    return this.db.prepare('SELECT * FROM campaign_messages WHERE campaign_id = ? ORDER BY seq')
      .all<Record<string, unknown> & { meta_json: string }>(campaignId)
      .map((r) => readStored(`message ${r.id}`, () => campaignMessageSchema.parse({
        ...r, meta: JSON.parse(r.meta_json)
      })))
  }

  insertConcept(campaignId: string, concept: Concept, sort?: number): void {
    const c = conceptSchema.parse(concept)
    this.db.prepare(`INSERT INTO campaign_concepts (id, campaign_id, body_json, status, sort, created_at)
      SELECT ?, ?, ?, ?, COALESCE(?, COALESCE(MAX(sort), -1) + 1), ? FROM campaign_concepts WHERE campaign_id = ?`)
      .run(c.id, campaignId, canonicalJson(c), c.status, sort ?? null, c.createdAt, campaignId)
  }

  conceptSort(id: string): number | null {
    return this.db.prepare('SELECT sort FROM campaign_concepts WHERE id = ?').get<{ sort: number }>(id)?.sort ?? null
  }

  setConceptStatus(id: string, status: Concept['status']): void {
    this.db.prepare('UPDATE campaign_concepts SET status = ? WHERE id = ?').run(status, id)
  }

  getConcept(id: string): { campaignId: string; concept: Concept; contentHash: string } | null {
    const row = this.db.prepare('SELECT * FROM campaign_concepts WHERE id = ?')
      .get<StatusRow & { id: string; campaign_id: string }>(id)
    return row ? readStored(`concept ${id}`, () => {
      const original = conceptSchema.parse(JSON.parse(row.body_json))
      if (original.id !== row.id) throw new Error('Concept identity does not match its row')
      return { campaignId: row.campaign_id, contentHash: contentHash(original),
        concept: conceptSchema.parse({ ...original, status: row.status }) }
    }) : null
  }

  listConcepts(campaignId: string): Concept[] {
    return this.db.prepare('SELECT id FROM campaign_concepts WHERE campaign_id = ? ORDER BY sort, rowid')
      .all<{ id: string }>(campaignId).map(({ id }) => this.getConcept(id)!.concept)
  }

  selectConcept(campaignId: string, id: string): void {
    this.db.prepare(`UPDATE campaign_concepts SET status = 'rejected'
      WHERE campaign_id = ? AND status IN ('proposed','selected')`).run(campaignId)
    this.db.prepare("UPDATE campaign_concepts SET status = 'selected' WHERE id = ?").run(id)
  }

  insertDeliverable(deliverable: Deliverable): void {
    const d = deliverableSchema.parse(deliverable)
    this.db.prepare(`INSERT INTO campaign_deliverables (id, campaign_id, body_json, document_id, sort)
      VALUES (?, ?, ?, ?, ?)`).run(d.id, d.campaignId, canonicalJson(d), d.documentId, d.sort)
    this.db.prepare('INSERT INTO campaign_documents (id, deliverable_id, head_revision) VALUES (?, ?, 1)')
      .run(d.documentId, d.id)
  }

  getDeliverable(id: string): Deliverable | null {
    const row = this.db.prepare('SELECT id, campaign_id, document_id, body_json FROM campaign_deliverables WHERE id = ?')
      .get<BodyRow & { id: string; campaign_id: string; document_id: string }>(id)
    return row ? readStored(`deliverable ${id}`, () => {
      const d = deliverableSchema.parse(JSON.parse(row.body_json))
      if (d.id !== row.id || d.campaignId !== row.campaign_id || d.documentId !== row.document_id) {
        throw new Error('Deliverable identity does not match its row')
      }
      return d
    }) : null
  }

  getDocumentOwner(id: string): Deliverable | null {
    const row = this.db.prepare('SELECT deliverable_id FROM campaign_documents WHERE id = ?')
      .get<{ deliverable_id: string }>(id)
    if (!row) return null
    const owner = this.getDeliverable(row.deliverable_id)
    if (!owner || owner.documentId !== id) throw new AppError('IO_ERROR', `Corrupt campaign data: document ${id} ownership`)
    return owner
  }

  removeDeliverable(id: string): void {
    this.db.prepare('UPDATE campaign_deliverables SET removed = 1 WHERE id = ?').run(id)
  }

  listDeliverables(campaignId: string): Deliverable[] {
    return this.db.prepare(`SELECT id FROM campaign_deliverables
      WHERE campaign_id = ? AND removed = 0 ORDER BY sort, rowid`).all<{ id: string }>(campaignId)
      .map(({ id }) => this.getDeliverable(id)!)
  }

  getHead(documentId: string): number | null {
    return this.db.prepare('SELECT head_revision FROM campaign_documents WHERE id = ?')
      .get<{ head_revision: number }>(documentId)?.head_revision ?? null
  }

  getDocumentRevision(documentId: string, revision: number): DocumentRevision | null {
    const row = this.db.prepare(`SELECT r.*, d.deliverable_id FROM campaign_document_revisions r
      JOIN campaign_documents d ON d.id = r.document_id WHERE r.document_id = ? AND r.revision = ?`)
      .get<RevisionRow>(documentId, revision)
    return row ? this.readRevision(row) : null
  }

  listDocumentRevisions(documentId: string): DocumentRevision[] {
    return this.db.prepare(`SELECT r.*, d.deliverable_id FROM campaign_document_revisions r
      JOIN campaign_documents d ON d.id = r.document_id WHERE r.document_id = ? ORDER BY r.revision`)
      .all<RevisionRow>(documentId).map((row) => this.readRevision(row))
  }

  private readRevision(row: RevisionRow): DocumentRevision {
    return readStored(`document ${row.document_id} revision ${row.revision}`, () => {
      const doc = compositionSchema.parse(JSON.parse(row.body_json))
      if (doc.id !== row.document_id || doc.deliverableId !== row.deliverable_id || contentHash(doc) !== row.content_hash) {
        throw new Error('Document identity or content hash does not match stored revision')
      }
      return { doc, revision: row.revision, contentHash: row.content_hash,
        changeSetId: row.change_set_id, createdAt: row.created_at }
    })
  }

  insertRevision(doc: CampaignComposition, revision: number, changeSetId: string | null, at: string): void {
    const valid = compositionSchema.parse(doc)
    this.db.prepare(`INSERT INTO campaign_document_revisions
      (document_id, revision, body_json, content_hash, change_set_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(valid.id, revision, canonicalJson(valid), contentHash(valid), changeSetId, at)
  }

  advanceHead(documentId: string, expected: number): boolean {
    return this.db.prepare(`UPDATE campaign_documents SET head_revision = head_revision + 1
      WHERE id = ? AND head_revision = ?`).run(documentId, expected).changes === 1
  }

  getChangeSet(id: string): ChangeSet | null {
    const row = this.db.prepare('SELECT id, campaign_id, undo_of, body_json, status FROM campaign_change_sets WHERE id = ?')
      .get<StatusRow & { id: string; campaign_id: string; undo_of: string | null }>(id)
    return row ? readStored(`change set ${id}`, () => {
      const c = changeSetSchema.parse(JSON.parse(row.body_json))
      if (c.id !== row.id || c.campaignId !== row.campaign_id || c.undoOf !== row.undo_of) {
        throw new Error('Change set identity does not match its row')
      }
      return changeSetSchema.parse({ ...c, status: row.status })
    }) : null
  }

  listChangeSets(campaignId: string): ChangeSet[] {
    return this.db.prepare('SELECT id FROM campaign_change_sets WHERE campaign_id = ? ORDER BY rowid')
      .all<{ id: string }>(campaignId).map(({ id }) => this.getChangeSet(id)!)
  }

  insertChangeSet(changeSet: ChangeSet): void {
    const c = changeSetSchema.parse(changeSet)
    this.db.prepare(`INSERT INTO campaign_change_sets (id, campaign_id, body_json, status, undo_of, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(c.id, c.campaignId, canonicalJson(c), c.status, c.undoOf, c.at)
  }

  markUndone(id: string): void {
    this.db.prepare("UPDATE campaign_change_sets SET status = 'undone' WHERE id = ?").run(id)
  }

  insertApproval(campaignId: string, approval: Approval): void {
    const a = approvalSchema.parse(approval)
    this.db.prepare(`INSERT INTO campaign_approvals
      (id, campaign_id, subject, subject_id, revision, content_hash, note, "by", at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(a.id, campaignId, a.subject, a.subjectId, a.revision, a.contentHash, a.note, a.by, a.at)
  }

  listApprovals(campaignId: string): Approval[] {
    return this.db.prepare(`SELECT id, subject, subject_id AS subjectId, revision,
      content_hash AS contentHash, note, "by", at FROM campaign_approvals WHERE campaign_id = ? ORDER BY rowid`)
      .all(campaignId).map((row) => readStored(`approval in ${campaignId}`, () => approvalSchema.parse(row)))
  }

  approvedRevision(documentId: string): number | null {
    // Insertion order is stable even with equal timestamps or clock adjustments.
    const row = this.db.prepare(`SELECT id, subject, subject_id AS subjectId, revision,
      content_hash AS contentHash, note, "by", at FROM campaign_approvals
      WHERE subject_id = ? AND subject != 'concept' ORDER BY rowid DESC LIMIT 1`)
      .get(documentId)
    return row ? readStored(`approval for ${documentId}`, () => approvalSchema.parse(row).revision) : null
  }

  insertExport(value: CampaignExport): void {
    const e = campaignExportSchema.parse(value)
    this.db.prepare(`INSERT INTO campaign_exports
      (id, campaign_id, status, manifest_json, rel_path, error, created_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(e.id, e.campaignId, e.status, e.manifest === null ? null : JSON.stringify(e.manifest),
        e.relPath, e.error, e.createdAt, e.completedAt)
  }

  getExport(id: string): CampaignExport | null {
    const row = this.db.prepare('SELECT campaign_id FROM campaign_exports WHERE id = ?')
      .get<{ campaign_id: string }>(id)
    return row ? this.listExports(row.campaign_id).find((e) => e.id === id) ?? null : null
  }

  finishExport(value: CampaignExport): void {
    const e = campaignExportSchema.parse(value)
    this.db.prepare(`UPDATE campaign_exports SET status = ?, manifest_json = ?, rel_path = ?, error = ?,
      completed_at = ? WHERE id = ?`).run(e.status, e.manifest === null ? null : JSON.stringify(e.manifest),
      e.relPath, e.error, e.completedAt, e.id)
  }

  listExports(campaignId: string): CampaignExport[] {
    return this.db.prepare(`SELECT id, campaign_id AS campaignId, status, manifest_json,
      rel_path AS relPath, error, created_at AS createdAt, completed_at AS completedAt
      FROM campaign_exports WHERE campaign_id = ? ORDER BY rowid`)
      .all<Record<string, unknown> & { manifest_json: string | null }>(campaignId)
      .map((r) => readStored(`export ${r.id}`, () => campaignExportSchema.parse({
        ...r, manifest: r.manifest_json === null ? null : JSON.parse(r.manifest_json)
      })))
  }

  insertSourceAttachment(value: SourceAttachment): void {
    const a = sourceAttachmentSchema.parse(value)
    this.db.prepare(`INSERT INTO campaign_source_attachments
      (id, campaign_id, sha256, original_name, mime, rel_path, owner_scope, derived_asset_id,
       derived_text, library_asset_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(a.id, a.campaignId, a.sha256, a.originalName, a.mime, a.relPath, a.ownerScope,
        a.derivedAssetId, a.derivedText, a.libraryAssetId, a.createdAt)
  }

  listSourceAttachments(campaignId: string): SourceAttachment[] {
    return this.db.prepare(`SELECT id, campaign_id AS campaignId, sha256, original_name AS originalName,
      mime, rel_path AS relPath, owner_scope AS ownerScope, derived_asset_id AS derivedAssetId,
      derived_text AS derivedText, library_asset_id AS libraryAssetId, created_at AS createdAt
      FROM campaign_source_attachments WHERE campaign_id = ? ORDER BY rowid`)
      .all(campaignId).map((r) => readStored(`source attachment in ${campaignId}`, () => sourceAttachmentSchema.parse(r)))
  }

  insertJobLink(value: CampaignJobLink): void {
    const j = jobLinkSchema.parse(value)
    this.db.prepare(`INSERT INTO campaign_job_links (job_id, campaign_id, purpose, target_json, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(j.jobId, j.campaignId, j.purpose, JSON.stringify(j.target), j.createdAt)
  }

  getJobLink(jobId: string): CampaignJobLink | null {
    const row = this.db.prepare('SELECT campaign_id FROM campaign_job_links WHERE job_id = ?')
      .get<{ campaign_id: string }>(jobId)
    return row ? this.listJobLinks(row.campaign_id).find((j) => j.jobId === jobId) ?? null : null
  }

  listJobLinks(campaignId: string): CampaignJobLink[] {
    return this.db.prepare(`SELECT job_id AS jobId, campaign_id AS campaignId, purpose,
      target_json, created_at AS createdAt FROM campaign_job_links WHERE campaign_id = ? ORDER BY rowid`)
      .all<Record<string, unknown> & { target_json: string }>(campaignId)
      .map((r) => readStored(`job link ${r.jobId}`, () => jobLinkSchema.parse({ ...r, target: JSON.parse(r.target_json) })))
  }
}
