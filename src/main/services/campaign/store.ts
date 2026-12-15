import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { AppError } from '@shared/ipc/envelope'
import {
  approvalSchema,
  campaignBriefSchema,
  campaignMessageSchema,
  changeSetSchema,
  conceptSchema,
  deliverableViewSchema,
  emptyBrief,
  type Approval,
  type CampaignBrief,
  type CampaignMessage,
  type CampaignStage,
  type ChangeSet,
  type Concept,
  type DeliverableView
} from '@shared/campaign/domain'
import { canonicalJson, compositionSchema, type CampaignComposition } from '@shared/campaign/composition'
import { deliverableSchema, type Deliverable } from '@shared/campaign/deliverables'
import { applyOps } from '@shared/campaign/ops'
import { conceptContentFields, diffConceptFields, lineageOf } from '@shared/campaign/concept-versions'
import { resolveScope, scopeLabel } from '@shared/campaign/scope'
import { PLACEMENT_CATALOG_VERSION } from '@shared/campaign/placements'
import type { Database } from '../../db/driver'
import { CampaignQcRepository, summarizeQc } from './qc-repo'
import {
  CampaignRepository,
  campaignSchema,
  jobLinkSchema,
  sourceAttachmentSchema,
  type Campaign,
  type CampaignExport,
  type CampaignJobLink,
  type DocumentRevision,
  type SourceAttachment
} from '../../repositories/campaign'

export type ApplyChangeSetInput = Pick<ChangeSet, 'id' | 'campaignId' | 'request' | 'scope' | 'targetIds' | 'ops'> &
  Partial<Pick<ChangeSet, 'origin' | 'userText' | 'editorAction'>>
export type SourceAttachmentInput = Omit<z.input<typeof sourceAttachmentSchema>, 'id' | 'createdAt'> & {
  id?: string
}
export type JobLinkInput = Omit<CampaignJobLink, 'createdAt'>
const applyInputSchema = changeSetSchema.pick({
  id: true, campaignId: true, request: true, scope: true, targetIds: true, ops: true, origin: true, userText: true, editorAction: true
}).extend({ id: z.string().min(1), targetIds: z.array(z.string().min(1)).min(1) })

export class CampaignStore {
  private readonly repo: CampaignRepository
  /** Advisory QC rows (0043); read for board summaries, written by runQc. */
  readonly qc: CampaignQcRepository

  constructor(
    private readonly db: Database,
    private readonly clock: () => string = () => new Date().toISOString(),
    private readonly newId: () => string = () => randomUUID()
  ) {
    this.repo = new CampaignRepository(db)
    this.qc = new CampaignQcRepository(db, clock)
  }

  createCampaign(input: { projectId: string; name: string; brandId?: string; productId?: string }): Campaign {
    return this.db.transaction(() => {
      if (this.db.prepare('SELECT id FROM campaigns LIMIT 1').get()) {
        throw new AppError('CONFLICT', 'This project database already contains a campaign')
      }
      const at = this.clock()
      const campaign = campaignSchema.parse({
        ...input, id: this.newId(), brandId: input.brandId ?? null, productId: input.productId ?? null,
        stage: 'brief', brief: emptyBrief(), revision: 0, libraryPins: {},
        placementCatalogVersion: PLACEMENT_CATALOG_VERSION, createdAt: at, updatedAt: at
      })
      this.repo.insertCampaign(campaign)
      return campaign
    })
  }

  getCampaign(projectId: string): Campaign | null {
    return this.repo.getCampaign(projectId)
  }

  private requireCampaign(id: string): Campaign {
    const campaign = this.repo.getCampaignById(id)
    if (!campaign) throw new AppError('NOT_FOUND', `Campaign ${id} not found`)
    return campaign
  }

  updateBrief(campaignId: string, brief: CampaignBrief, expectedRevision: number): number {
    return this.db.transaction(() => {
      this.requireCampaign(campaignId)
      z.number().int().nonnegative().parse(expectedRevision)
      if (!this.repo.updateBrief(campaignId, campaignBriefSchema.parse(brief), expectedRevision, this.clock())) {
        throw new AppError('CONFLICT', 'The campaign brief changed; reload it before saving')
      }
      return expectedRevision + 1
    })
  }

  setStage(campaignId: string, stage: CampaignStage): void {
    this.db.transaction(() => {
      this.requireCampaign(campaignId)
      this.repo.setStage(campaignId, stage, this.clock())
    })
  }

  setLibraryPins(campaignId: string, pins: Record<string, string>): void {
    this.db.transaction(() => {
      this.requireCampaign(campaignId)
      this.repo.setLibraryPins(campaignId, pins, this.clock())
    })
  }

  setPlacementCatalogVersion(campaignId: string, version: string): void {
    this.db.transaction(() => {
      this.requireCampaign(campaignId)
      this.repo.setPlacementCatalogVersion(campaignId, version, this.clock())
    })
  }

  appendMessage(campaignId: string, input: Omit<z.input<typeof campaignMessageSchema>, 'id' | 'at'> & {
    id?: string; at?: string
  }): CampaignMessage {
    return this.db.transaction(() => {
      this.requireCampaign(campaignId)
      const msg = campaignMessageSchema.parse({ ...input, id: input.id ?? this.newId(), at: input.at ?? this.clock() })
      this.repo.appendMessage(campaignId, msg)
      return msg
    })
  }

  listMessages(campaignId: string): CampaignMessage[] {
    this.requireCampaign(campaignId)
    return this.repo.listMessages(campaignId)
  }

  addConcepts(campaignId: string, concepts: Concept[]): Concept[] {
    return this.db.transaction(() => {
      this.requireCampaign(campaignId)
      const parsed = concepts.map((c) => conceptSchema.parse(c))
      for (const concept of parsed) {
        if (concept.status !== 'proposed') throw new AppError('INVALID_INPUT', 'New concepts must be proposed')
        this.repo.insertConcept(campaignId, concept)
      }
      return parsed
    })
  }

  listConcepts(campaignId: string): Concept[] {
    this.requireCampaign(campaignId)
    return this.repo.listConcepts(campaignId)
  }

  reviseConcept(campaignId: string, previousId: string, body: Concept, requestId?: string): Concept {
    return this.db.transaction(() => {
      this.requireCampaign(campaignId)
      const previous = this.repo.getConcept(previousId)
      if (!previous || previous.campaignId !== campaignId) throw new AppError('CONFLICT', 'Concept changed; reload and retry')
      const parsed = conceptSchema.parse(body)
      const all = this.repo.listConcepts(campaignId)
      const child = all.find((concept) => concept.revisionOf === previousId)
      const comparableFields = [...conceptContentFields, 'whyItFits'] as const
      const sameContent = (a: Concept, b: Concept) => canonicalJson(Object.fromEntries(comparableFields.map((field) => [field, a[field]]))) ===
        canonicalJson(Object.fromEntries(comparableFields.map((field) => [field, b[field]])))
      // The request ID is an optional caller trace. A repeated identical write is
      // safe even if the caller lost the first response.
      void requestId
      if (child) {
        if (sameContent(child, parsed)) return child
        throw new AppError('CONFLICT', 'Concept changed; reload and retry')
      }
      const revised = conceptSchema.parse({
        ...parsed,
        id: this.newId(),
        lineageId: lineageOf(previous.concept),
        version: (previous.concept.version ?? 1) + 1,
        revisionOf: previousId,
        changedFields: diffConceptFields(previous.concept, parsed),
        status: previous.concept.status === 'selected' ? 'selected' : 'proposed',
        createdAt: this.clock()
      })
      this.repo.setConceptStatus(previousId, 'rejected')
      this.repo.insertConcept(campaignId, revised, this.repo.conceptSort(previousId) ?? undefined)
      return revised
    })
  }

  selectConcept(conceptId: string): Concept {
    return this.db.transaction(() => {
      const value = this.repo.getConcept(conceptId)
      if (!value) throw new AppError('NOT_FOUND', `Concept ${conceptId} not found`)
      if (this.repo.listConcepts(value.campaignId).some((concept) => concept.revisionOf === conceptId)) {
        throw new AppError('CONFLICT', 'An earlier concept version cannot be selected')
      }
      this.repo.selectConcept(value.campaignId, conceptId)
      return this.repo.getConcept(conceptId)!.concept
    })
  }

  addDeliverable(input: Deliverable, initialDoc: CampaignComposition): DocumentRevision {
    return this.db.transaction(() => {
      const d = deliverableSchema.parse(input)
      this.requireCampaign(d.campaignId)
      const doc = compositionSchema.parse(initialDoc)
      this.validateDocument(d, doc)
      this.repo.insertDeliverable(d)
      this.repo.insertRevision(doc, 1, null, this.clock())
      return this.getDocument(d.documentId)
    })
  }

  private validateDocument(d: Deliverable, doc: CampaignComposition): void {
    // The shared canonical serializer uses plain objects for keyed revision maps.
    if (doc.id === '__proto__') throw new AppError('INVALID_INPUT', 'Reserved document identifier: __proto__')
    if (doc.deliverableId !== d.id || doc.id !== d.documentId) {
      throw new AppError('INVALID_INPUT', `Document identity does not match deliverable ${d.label}`)
    }
    if (doc.output.kind !== d.kind || doc.output.width !== d.width || doc.output.height !== d.height ||
        doc.output.duration !== d.duration) {
      throw new AppError('INVALID_INPUT', `Document output does not match deliverable ${d.label}`)
    }
    const dependency = doc.dependsOn
    if ((dependency.masterDocumentId === null) !== (dependency.masterRevision === null)) {
      throw new AppError('INVALID_INPUT', 'A master dependency requires both document and revision')
    }
    if (dependency.masterDocumentId !== null) {
      if (dependency.masterDocumentId === doc.id) throw new AppError('INVALID_INPUT', 'A document cannot depend on itself')
      const master = this.requireDocumentOwner(dependency.masterDocumentId)
      if (master.campaignId !== d.campaignId || !master.isMaster) {
        throw new AppError('INVALID_INPUT', 'The dependency must be a master in this campaign')
      }
      this.getDocumentRevision(dependency.masterDocumentId, dependency.masterRevision!)
    }
  }

  private requireDocumentOwner(documentId: string): Deliverable {
    const d = this.repo.getDocumentOwner(documentId)
    if (!d) throw new AppError('NOT_FOUND', `Document ${documentId} not found`)
    return d
  }

  removeDeliverable(id: string): void {
    this.db.transaction(() => {
      if (!this.repo.getDeliverable(id)) throw new AppError('NOT_FOUND', `Deliverable ${id} not found`)
      this.repo.removeDeliverable(id)
    })
  }

  listDeliverables(campaignId: string): Deliverable[] {
    this.requireCampaign(campaignId)
    return this.repo.listDeliverables(campaignId)
  }

  getDocument(documentId: string): DocumentRevision {
    const head = this.repo.getHead(documentId)
    if (head === null) throw new AppError('NOT_FOUND', `Document ${documentId} not found`)
    return this.getDocumentRevision(documentId, head)
  }

  getDocumentRevision(documentId: string, revision: number): DocumentRevision {
    const result = this.repo.getDocumentRevision(documentId, z.number().int().positive().parse(revision))
    if (!result) throw new AppError('NOT_FOUND', `Document ${documentId} revision ${revision} not found`)
    return result
  }

  listDocumentRevisions(documentId: string): DocumentRevision[] {
    this.requireDocumentOwner(documentId)
    return this.repo.listDocumentRevisions(documentId)
  }

  commitRevision(documentId: string, expectedHead: number, doc: CampaignComposition, changeSetId: string | null): DocumentRevision {
    return this.db.transaction(() => this.writeRevision(documentId, expectedHead, doc, changeSetId))
  }

  private writeRevision(documentId: string, expectedHead: number, input: CampaignComposition, changeSetId: string | null): DocumentRevision {
    const owner = this.requireDocumentOwner(documentId)
    z.number().int().positive().parse(expectedHead)
    const doc = compositionSchema.parse(input)
    this.validateDocument(owner, doc)
    if (!this.repo.advanceHead(documentId, expectedHead)) {
      throw new AppError('CONFLICT', `${owner.label} changed after revision ${expectedHead}; reload before editing`)
    }
    this.repo.insertRevision(doc, expectedHead + 1, changeSetId, this.clock())
    return this.getDocument(documentId)
  }

  /**
   * `options.expectedRevisions` is a compare-and-set guard for writers that
   * judged one specific revision (QC auto-fix): any other head is a CONFLICT.
   */
  applyChangeSet(input: ApplyChangeSetInput, options: { expectedRevisions?: Record<string, number>; respectPins?: boolean } = {}): ChangeSet {
    return this.db.transaction(() => {
      const existing = this.repo.getChangeSet(input.id)
      if (existing) {
        if (existing.campaignId !== input.campaignId) throw new AppError('CONFLICT', 'Change set ID belongs to another campaign')
        return existing
      }
      const value = applyInputSchema.parse(input)
      this.requireCampaign(value.campaignId)
      const deliverables = this.repo.listDeliverables(value.campaignId)
      const resolved = resolveScope(value.scope, deliverables)
      if (resolved.status !== 'ok') {
        throw new AppError('INVALID_INPUT', resolved.status === 'empty' ? resolved.message : resolved.question)
      }
      if (new Set(value.targetIds).size !== value.targetIds.length || resolved.ids.length !== value.targetIds.length ||
          value.targetIds.some((id) => !resolved.ids.includes(id))) {
        throw new AppError('INVALID_INPUT', 'Target deliverables do not match the resolved scope')
      }
      const change: ChangeSet = { ...value, scopeLabel: scopeLabel(value.scope, value.targetIds.length),
        before: {}, after: {}, summary: [], skipped: [], status: 'applied', undoOf: null, at: this.clock() }
      for (const id of value.targetIds) {
        const deliverable = deliverables.find((d) => d.id === id)!
        const head = this.getDocument(deliverable.documentId)
        const expected = options.expectedRevisions?.[deliverable.documentId]
        if (expected !== undefined && head.revision !== expected) {
          throw new AppError('CONFLICT', `${deliverable.label} changed after revision ${expected}`)
        }
        const result = applyOps(head.doc, value.ops, { respectPins: options.respectPins ?? value.targetIds.length > 1 })
        change.skipped.push(...result.skipped.map((s) => `${deliverable.label}: ${s.reason}`))
        if (canonicalJson(result.doc) === canonicalJson(head.doc)) continue
        const next = this.writeRevision(deliverable.documentId, head.revision, result.doc, value.id)
        change.before[deliverable.documentId] = head.revision
        change.after[deliverable.documentId] = next.revision
        change.summary.push(...result.changes.map((c) => `${deliverable.label}: ${c.description}`))
      }
      this.repo.insertChangeSet(change)
      return changeSetSchema.parse(change)
    })
  }

  undoChangeSet(changeSetId: string, undoId: string): ChangeSet {
    return this.db.transaction(() => {
      z.string().min(1).parse(undoId)
      const existing = this.repo.getChangeSet(undoId)
      if (existing) {
        if (existing.undoOf !== changeSetId) throw new AppError('CONFLICT', 'Undo ID already belongs to another operation')
        return existing
      }
      const original = this.repo.getChangeSet(changeSetId)
      if (!original) throw new AppError('NOT_FOUND', `Change set ${changeSetId} not found`)
      if (original.status !== 'applied') throw new AppError('CONFLICT', 'This change set has already been undone or failed')
      // Check every head before any write so the conflict names the edited deliverable.
      const restore = Object.entries(original.before).map(([id, revision]) => {
        const owner = this.requireDocumentOwner(id)
        const head = this.repo.getHead(id)
        if (head === null) throw new AppError('NOT_FOUND', `${owner.label} has no revisions`)
        // Content identity, not revision number: after "apply A, apply B,
        // undo B" the head is a new revision whose content equals A's result.
        if (head !== original.after[id] && this.getDocumentRevision(id, head).contentHash !== this.getDocumentRevision(id, original.after[id]!).contentHash) {
          throw new AppError('CONFLICT', `${owner.label} changed after this operation; undo would overwrite later work`)
        }
        return { owner, previous: this.getDocumentRevision(id, revision), head }
      })
      const undo: ChangeSet = { id: undoId, campaignId: original.campaignId, request: `Undo: ${original.request}`,
        scope: original.scope, scopeLabel: original.scopeLabel, targetIds: original.targetIds, ops: [],
        before: {}, after: {}, summary: [], skipped: [], status: 'applied', undoOf: changeSetId, at: this.clock(), origin: 'undo' }
      for (const { owner, previous, head } of restore) {
        const next = this.writeRevision(owner.documentId, head, previous.doc, undoId)
        undo.before[owner.documentId] = head
        undo.after[owner.documentId] = next.revision
        undo.summary.push(`${owner.label}: restored revision ${previous.revision} as r${next.revision}`)
      }
      this.repo.insertChangeSet(undo)
      this.repo.markUndone(changeSetId)
      return changeSetSchema.parse(undo)
    })
  }

  getChangeSet(id: string): ChangeSet | null { return this.repo.getChangeSet(id) }
  listChangeSets(campaignId: string): ChangeSet[] {
    this.requireCampaign(campaignId)
    return this.repo.listChangeSets(campaignId)
  }

  approve(input: { campaignId: string; subject: Approval['subject']; subjectId: string; revision: number; note?: string }): Approval {
    return this.db.transaction(() => {
      this.requireCampaign(input.campaignId)
      let hash: string
      let subjectId = input.subjectId
      if (input.subject === 'concept') {
        const found = this.repo.getConcept(subjectId)
        if (!found || found.campaignId !== input.campaignId) throw new AppError('NOT_FOUND', `Concept ${subjectId} not found`)
        if (input.revision !== 0) throw new AppError('INVALID_INPUT', 'Concept approvals use revision 0')
        hash = found.contentHash
      } else {
        // Accept board IDs at the boundary; store document IDs for unambiguous revision lookup.
        const deliverable = this.repo.getDeliverable(subjectId)
        const documentOwner = this.repo.getDocumentOwner(subjectId)
        if (documentOwner && deliverable && deliverable.documentId !== subjectId) {
          throw new AppError('INVALID_INPUT', 'Approval identifier is ambiguous between a document and a deliverable')
        }
        subjectId = documentOwner ? subjectId : deliverable?.documentId ?? subjectId
        const owner = this.requireDocumentOwner(subjectId)
        if (owner.campaignId !== input.campaignId) throw new AppError('NOT_FOUND', 'Document is not in this campaign')
        if ((input.subject === 'master-still' && (!owner.isMaster || owner.kind !== 'static')) ||
            (input.subject === 'master-motion' && (!owner.isMaster || owner.kind !== 'video'))) {
          throw new AppError('INVALID_INPUT', 'Approval subject does not match the master deliverable')
        }
        hash = this.getDocumentRevision(subjectId, input.revision).contentHash
      }
      const approval = approvalSchema.parse({ ...input, subjectId, id: this.newId(),
        contentHash: hash, note: input.note ?? '', by: 'human', at: this.clock() })
      this.repo.insertApproval(input.campaignId, approval)
      return approval
    })
  }

  approvedRevision(documentId: string): number | null {
    this.requireDocumentOwner(documentId)
    return this.repo.approvedRevision(documentId)
  }

  listApprovals(campaignId: string): Approval[] {
    this.requireCampaign(campaignId)
    return this.repo.listApprovals(campaignId)
  }

  listDeliverableViews(campaignId: string): DeliverableView[] {
    return this.db.transaction(() => {
      const deliverables = this.listDeliverables(campaignId)
      return deliverables.map((d) => {
        const head = this.getDocument(d.documentId)
        const approved = this.approvedRevision(d.documentId)
        let staleReason: string | null = null
        const dependency = head.doc.dependsOn
        // "Make the master again" creates NEW master documents; a deliverable
        // derived from the replaced master is stale too (seen live: it kept the
        // old master's content and "Build deliverables" built 0).
        const currentMaster = d.isMaster ? undefined : deliverables.find((m) => m.isMaster && m.kind === d.kind)
        if (currentMaster && dependency.masterDocumentId !== null && dependency.masterDocumentId !== currentMaster.documentId) {
          staleReason = `Master ${d.kind === 'static' ? 'still' : 'motion'} was remade`
        } else if (dependency.masterDocumentId !== null && dependency.masterRevision !== null) {
          const master = this.getDocument(dependency.masterDocumentId)
          const upstream = this.approvedRevision(dependency.masterDocumentId) ?? master.revision
          if (upstream > dependency.masterRevision) {
            staleReason = `Master ${master.doc.output.kind === 'static' ? 'still' : 'motion'} changed (r${dependency.masterRevision} → r${upstream})`
          }
        }
        return deliverableViewSchema.parse({ ...d, headRevision: head.revision, approvedRevision: approved,
          // An approval of content built from an older master is out of date too.
          status: staleReason ? 'stale' : approved === head.revision ? 'approved' : 'draft',
          staleReason, rulesStatus: d.rules.status, sourceUrl: d.rules.source.url,
          qc: summarizeQc(this.qc.listForDocument(d.documentId), head.revision) })
      })
    })
  }

  createExport(campaignId: string): CampaignExport {
    return this.db.transaction(() => {
      this.requireCampaign(campaignId)
      const value: CampaignExport = { id: this.newId(), campaignId, status: 'staging', manifest: null,
        relPath: null, error: null, createdAt: this.clock(), completedAt: null }
      this.repo.insertExport(value)
      return value
    })
  }

  finishExport(id: string, result: { status: Exclude<CampaignExport['status'], 'staging'>;
    manifest?: CampaignExport['manifest']; relPath?: string | null; error?: string | null }): CampaignExport {
    return this.db.transaction(() => {
      const current = this.repo.getExport(id)
      if (!current) throw new AppError('NOT_FOUND', `Export ${id} not found`)
      if (current.status !== 'staging') throw new AppError('CONFLICT', 'Export is already finished')
      z.enum(['complete', 'failed', 'cancelled']).parse(result.status)
      const value: CampaignExport = { ...current, status: result.status, manifest: result.manifest ?? null,
        relPath: result.relPath ?? null, error: result.error ?? null, completedAt: this.clock() }
      this.repo.finishExport(value)
      return value
    })
  }

  listExports(campaignId: string): CampaignExport[] {
    this.requireCampaign(campaignId)
    return this.repo.listExports(campaignId)
  }

  addSourceAttachment(input: SourceAttachmentInput): SourceAttachment {
    return this.db.transaction(() => {
      this.requireCampaign(input.campaignId)
      const value = sourceAttachmentSchema.parse({ ...input, id: input.id ?? this.newId(), createdAt: this.clock() })
      const existing = this.repo.listSourceAttachments(input.campaignId).find((a) => a.sha256 === value.sha256)
      if (existing) return existing
      this.repo.insertSourceAttachment(value)
      return value
    })
  }

  listSourceAttachments(campaignId: string): SourceAttachment[] {
    this.requireCampaign(campaignId)
    return this.repo.listSourceAttachments(campaignId)
  }

  linkJob(input: JobLinkInput): CampaignJobLink {
    return this.db.transaction(() => {
      this.requireCampaign(input.campaignId)
      const value = jobLinkSchema.parse({ ...input, createdAt: this.clock() })
      const existing = this.repo.getJobLink(value.jobId)
      if (existing) {
        if (existing.campaignId !== value.campaignId || existing.purpose !== value.purpose ||
            !isDeepStrictEqual(existing.target, value.target)) {
          throw new AppError('CONFLICT', 'Job is already linked to a different campaign purpose or target')
        }
        return existing
      }
      if (!this.db.prepare('SELECT id FROM generation_jobs WHERE id = ?').get(value.jobId)) {
        throw new AppError('NOT_FOUND', `Generation job ${value.jobId} not found`)
      }
      this.repo.insertJobLink(value)
      return value
    })
  }

  listJobLinks(campaignId: string): CampaignJobLink[] {
    this.requireCampaign(campaignId)
    return this.repo.listJobLinks(campaignId)
  }
}
