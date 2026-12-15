/** Advisory machine QC rows (migration 0043, append-only). Never approvals. */
import { randomUUID } from 'node:crypto'
import { qcCheckSchema, qcIssueSchema, type QcCheck, type QcSummary } from '@shared/campaign/domain'
import { z } from 'zod'
import type { Database } from '../../db/driver'

interface Raw {
  id: string
  campaign_id: string
  document_id: string
  revision: number
  round: number
  verdict: string
  score: number | null
  issues_json: string
  fix_change_set_id: string | null
  model: string
  images_json: string
  created_at: string
}

const toCheck = (r: Raw): QcCheck =>
  qcCheckSchema.parse({
    id: r.id,
    campaignId: r.campaign_id,
    documentId: r.document_id,
    revision: r.revision,
    round: r.round,
    verdict: r.verdict,
    score: r.score,
    issues: z.array(qcIssueSchema).catch([]).parse(JSON.parse(r.issues_json)),
    fixChangeSetId: r.fix_change_set_id,
    model: r.model,
    images: z.array(z.string()).catch([]).parse(JSON.parse(r.images_json)),
    createdAt: r.created_at
  })

export type QcCheckInput = Omit<QcCheck, 'id' | 'createdAt'> & { id?: string }

export class CampaignQcRepository {
  constructor(
    private readonly db: Database,
    private readonly clock: () => string = () => new Date().toISOString()
  ) {}

  insert(input: QcCheckInput): QcCheck {
    const value = qcCheckSchema.parse({ ...input, id: input.id ?? randomUUID(), createdAt: this.clock() })
    this.db
      .prepare(
        `INSERT INTO campaign_qc_checks (id, campaign_id, document_id, revision, round, verdict, score, issues_json, fix_change_set_id, model, images_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        value.id,
        value.campaignId,
        value.documentId,
        value.revision,
        value.round,
        value.verdict,
        value.score,
        JSON.stringify(value.issues),
        value.fixChangeSetId,
        value.model,
        JSON.stringify(value.images),
        value.createdAt
      )
    return value
  }

  listForDocument(documentId: string): QcCheck[] {
    return (this.db.prepare('SELECT * FROM campaign_qc_checks WHERE document_id = ? ORDER BY revision, created_at, rowid').all(documentId) as Raw[]).map(toCheck)
  }

  forRevision(documentId: string, revision: number): QcCheck | null {
    const row = this.db.prepare('SELECT * FROM campaign_qc_checks WHERE document_id = ? AND revision = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(documentId, revision) as Raw | undefined
    return row ? toCheck(row) : null
  }

  listForCampaign(campaignId: string): QcCheck[] {
    return (this.db.prepare('SELECT * FROM campaign_qc_checks WHERE campaign_id = ? ORDER BY created_at, rowid').all(campaignId) as Raw[]).map(toCheck)
  }
}

/**
 * Board summary for a document's head revision. A head with no row is
 * `pending` (the renderer's QC runner will check it); a head produced by a QC
 * fix carries how many issues the fix chain addressed.
 */
export function summarizeQc(checks: QcCheck[], headRevision: number): QcSummary {
  const sorted = [...checks].sort((a, b) => a.revision - b.revision || a.createdAt.localeCompare(b.createdAt))
  const head = [...sorted].reverse().find((c) => c.revision === headRevision) ?? null
  // Consecutive fixed rows immediately before the head = the auto-fix chain.
  let fixedCount = 0
  let rev = headRevision - 1
  for (;;) {
    const fixed = [...sorted].reverse().find((c) => c.revision === rev && c.verdict === 'fixed')
    if (!fixed) break
    fixedCount += Math.max(1, fixed.issues.length)
    rev -= 1
  }
  if (!head) {
    return { verdict: 'pass', score: null, issues: [], revision: headRevision, fixedCount, pending: true }
  }
  return {
    verdict: head.verdict,
    score: head.score,
    issues: head.issues,
    revision: head.revision,
    fixedCount,
    // A 'fixed' row on the head means the fix did not produce a new revision yet (in flight).
    pending: head.verdict === 'fixed'
  }
}

/** Round for a new check of `revision`: fixes already applied in its lineage. */
export function qcRoundFor(checks: QcCheck[], revision: number): number {
  const previous = [...checks].reverse().find((c) => c.revision === revision - 1)
  return previous?.verdict === 'fixed' ? previous.round + 1 : 0
}
