import { randomUUID } from 'node:crypto'
import { AppError } from '@shared/ipc/envelope'
import type { Database } from '../db/driver'

export type BudgetPhase = 'validation' | 'production'
const NANO = 1_000_000_000
const usd = (nano: number): number => nano / NANO
const nano = (amount: number): number => {
  if (!Number.isFinite(amount) || amount < 0 || !Number.isSafeInteger(Math.ceil(amount * NANO)))
    throw new AppError('INVALID_INPUT', 'The budget amount must be a nonnegative USD amount.')
  return Math.ceil(amount * NANO)
}

export {
  budgetPricingRuleSchema,
  productionBudgetConfigSchema
} from '@shared/domain/production-budget'
export type {
  BudgetPricingRule,
  ProductionBudgetConfig,
  ProductionBudgetSnapshot
} from '@shared/domain/production-budget'
import {
  budgetPricingRuleSchema,
  productionBudgetConfigSchema,
  type BudgetPricingRule,
  type ProductionBudgetConfig,
  type ProductionBudgetSnapshot
} from '@shared/domain/production-budget'
interface CampaignRow {
  id: string
  project_ids: string
  cap_nano_usd: number
  validation_nano_usd: number
  phase: BudgetPhase
  enabled: number
  account_fingerprint: string | null
  pricing_rules: string
  revision: number
  created_at: string
  updated_at: string
}
interface ReservationRow {
  id: string
  campaign_id: string
  project_id: string
  endpoint_id: string
  request_id: string | null
  phase: BudgetPhase
  reserved_nano_usd: number
  actual_nano_usd: number | null
  status: 'reserved' | 'submitted' | 'uncertain' | 'reconciled' | 'rejected'
  estimate_basis: string
  billing_evidence: string | null
  created_at: string
  updated_at: string
}
export interface BudgetContext {
  campaignId: string
  revision: number
  projectId: string
  phase: BudgetPhase
  pricingRules: BudgetPricingRule[]
  accountFingerprint: string | null
}

export class ProductionBudgetService {
  constructor(private readonly db: Database) {}

  configure(input: ProductionBudgetConfig): ProductionBudgetSnapshot {
    const config = productionBudgetConfigSchema.parse(input)
    const cap = nano(config.capUsd),
      allocation = nano(config.validationAllocationUsd)
    if (allocation > cap)
      throw new AppError('INVALID_INPUT', 'Validation allocation exceeds the campaign cap.')
    return this.db.transaction(() => {
      const totals = this.totals(config.campaignId)
      if (
        totals.total > cap ||
        totals.validation > allocation ||
        totals.production > cap - allocation
      )
        throw new AppError(
          'CONFLICT',
          'The new allocation is below money already spent or reserved.'
        )
      const now = new Date().toISOString()
      if (config.enabled)
        this.db
          .prepare(
            'UPDATE production_budget_campaigns SET enabled = 0 WHERE enabled = 1 AND id != ?'
          )
          .run(config.campaignId)
      this.db
        .prepare(
          `INSERT INTO production_budget_campaigns
        (id, project_ids, cap_nano_usd, validation_nano_usd, phase, enabled, pricing_rules, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET project_ids=excluded.project_ids, cap_nano_usd=excluded.cap_nano_usd,
        validation_nano_usd=excluded.validation_nano_usd, phase=excluded.phase, enabled=excluded.enabled,
        pricing_rules=excluded.pricing_rules, revision=production_budget_campaigns.revision+1, updated_at=excluded.updated_at`
        )
        .run(
          config.campaignId,
          JSON.stringify([...new Set(config.projectIds)]),
          cap,
          allocation,
          config.phase,
          Number(config.enabled),
          JSON.stringify(config.pricingRules),
          now,
          now
        )
      return this.getSnapshot(config.campaignId)!
    })
  }

  /** Unconfigured future projects retain normal operation; an explicitly active
   * campaign never silently authorizes spending for a different project. */
  context(projectId: string): BudgetContext | null {
    const row = this.db
      .prepare('SELECT * FROM production_budget_campaigns WHERE enabled = 1')
      .get<CampaignRow>()
    if (!row) return null
    if (!(JSON.parse(row.project_ids) as string[]).includes(projectId))
      throw new AppError(
        'CONFLICT',
        'This project is outside the active production budget. Update or disable the campaign explicitly.'
      )
    return {
      campaignId: row.id,
      revision: row.revision,
      projectId,
      phase: row.phase,
      pricingRules: budgetPricingRuleSchema.array().parse(JSON.parse(row.pricing_rules)),
      accountFingerprint: row.account_fingerprint
    }
  }

  reserve(
    context: BudgetContext,
    input: {
      endpointId: string
      estimatedUsd: number
      estimateBasis: string
      accountFingerprint: string
    }
  ): string {
    const amount = nano(input.estimatedUsd)
    if (amount <= 0)
      throw new AppError(
        'INVALID_INPUT',
        'A positive verified cost estimate is required before submission.'
      )
    return this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM production_budget_campaigns WHERE id=? AND enabled=1')
        .get<CampaignRow>(context.campaignId)
      if (
        !row ||
        row.revision !== context.revision ||
        row.phase !== context.phase ||
        !(JSON.parse(row.project_ids) as string[]).includes(context.projectId)
      )
        throw new AppError(
          'CONFLICT',
          'The campaign changed while pricing this request. Retry with the current budget.'
        )
      if (row.account_fingerprint && row.account_fingerprint !== input.accountFingerprint)
        throw new AppError(
          'CONFLICT',
          'The fal credential changed during this campaign. Reconcile the existing account before using another key.'
        )
      const totals = this.totals(row.id)
      const phaseUsed = context.phase === 'validation' ? totals.validation : totals.production
      const phaseCap =
        context.phase === 'validation'
          ? row.validation_nano_usd
          : row.cap_nano_usd - row.validation_nano_usd
      if (totals.total + amount > row.cap_nano_usd || phaseUsed + amount > phaseCap)
        throw new AppError(
          'CONFLICT',
          `Production budget blocked this $${input.estimatedUsd.toFixed(4)} request: $${usd(Math.max(0, Math.min(row.cap_nano_usd - totals.total, phaseCap - phaseUsed))).toFixed(4)} remains in ${context.phase}.`
        )
      const id = randomUUID(),
        now = new Date().toISOString()
      this.db
        .prepare(
          `INSERT INTO production_budget_reservations
        (id,campaign_id,project_id,endpoint_id,phase,reserved_nano_usd,status,estimate_basis,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'reserved',?,?,?)`
        )
        .run(
          id,
          row.id,
          context.projectId,
          input.endpointId,
          context.phase,
          amount,
          input.estimateBasis,
          now,
          now
        )
      if (!row.account_fingerprint)
        this.db
          .prepare('UPDATE production_budget_campaigns SET account_fingerprint=? WHERE id=?')
          .run(input.accountFingerprint, row.id)
      return id
    })
  }

  markSubmitted(id: string, requestId: string): void {
    this.db
      .prepare(
        "UPDATE production_budget_reservations SET status='submitted',request_id=?,updated_at=? WHERE id=? AND status='reserved'"
      )
      .run(requestId, new Date().toISOString(), id)
  }
  markUncertain(id: string): void {
    this.db
      .prepare(
        "UPDATE production_budget_reservations SET status='uncertain',updated_at=? WHERE id=? AND status IN ('reserved','submitted')"
      )
      .run(new Date().toISOString(), id)
  }
  markRequestUncertain(requestId: string): void {
    this.db
      .prepare(
        "UPDATE production_budget_reservations SET status='uncertain',updated_at=? WHERE request_id=? AND status IN ('reserved','submitted')"
      )
      .run(new Date().toISOString(), requestId)
  }
  releaseRejected(id: string): void {
    this.db
      .prepare(
        "UPDATE production_budget_reservations SET status='rejected',updated_at=? WHERE id=? AND status='reserved' AND request_id IS NULL"
      )
      .run(new Date().toISOString(), id)
  }
  /** Only authenticated request-level billing evidence may release a hold. */
  reconcile(input: {
    requestId: string
    endpointId: string
    costUsd: number
    evidence: string
  }): boolean {
    if (!input.evidence) throw new AppError('INVALID_INPUT', 'Billing evidence is required.')
    return (
      this.db
        .prepare(
          "UPDATE production_budget_reservations SET status='reconciled',actual_nano_usd=?,billing_evidence=?,updated_at=? WHERE request_id=? AND endpoint_id=? AND status!='rejected'"
        )
        .run(
          nano(input.costUsd),
          input.evidence,
          new Date().toISOString(),
          input.requestId,
          input.endpointId
        ).changes > 0
    )
  }

  pendingBilling(campaignId?: string): Array<{
    requestId: string
    endpointId: string
    createdAt: string
    accountFingerprint: string | null
  }> {
    // Include reconciled requests so an explicit refresh catches later billing
    // lines. A changed account must never release another account's reserve.
    const query = `SELECT r.*, c.account_fingerprint FROM production_budget_reservations r
      JOIN production_budget_campaigns c ON c.id=r.campaign_id
      WHERE r.request_id IS NOT NULL AND r.status IN ('submitted','uncertain','reconciled')`
    const rows = campaignId
      ? this.db
          .prepare(query + ' AND r.campaign_id=?')
          .all<ReservationRow & { account_fingerprint: string | null }>(campaignId)
      : this.db.prepare(query).all<ReservationRow & { account_fingerprint: string | null }>()
    return rows.map((r) => ({
      requestId: r.request_id!,
      endpointId: r.endpoint_id,
      createdAt: r.created_at,
      accountFingerprint: r.account_fingerprint
    }))
  }

  getSnapshot(campaignId?: string): ProductionBudgetSnapshot | null {
    const row = campaignId
      ? this.db
          .prepare('SELECT * FROM production_budget_campaigns WHERE id=?')
          .get<CampaignRow>(campaignId)
      : this.db
          .prepare('SELECT * FROM production_budget_campaigns WHERE enabled=1')
          .get<CampaignRow>()
    if (!row) return null
    const totals = this.totals(row.id)
    const reservations = this.db
      .prepare(
        'SELECT * FROM production_budget_reservations WHERE campaign_id=? ORDER BY created_at,id'
      )
      .all<ReservationRow>(row.id)
    const phaseCap =
      row.phase === 'validation'
        ? row.validation_nano_usd
        : row.cap_nano_usd - row.validation_nano_usd
    const phaseUsed = row.phase === 'validation' ? totals.validation : totals.production
    return {
      campaignId: row.id,
      projectIds: JSON.parse(row.project_ids) as string[],
      capUsd: usd(row.cap_nano_usd),
      validationAllocationUsd: usd(row.validation_nano_usd),
      phase: row.phase,
      enabled: Boolean(row.enabled),
      committedUsd: usd(totals.total),
      remainingUsd: usd(Math.max(0, row.cap_nano_usd - totals.total)),
      validationCommittedUsd: usd(totals.validation),
      productionCommittedUsd: usd(totals.production),
      phaseRemainingUsd: usd(
        Math.max(0, Math.min(row.cap_nano_usd - totals.total, phaseCap - phaseUsed))
      ),
      uncertainCount: reservations.filter(
        (r) => r.status === 'uncertain' || r.status === 'reserved'
      ).length,
      pricingRules: budgetPricingRuleSchema.array().parse(JSON.parse(row.pricing_rules)),
      reservations: reservations.map((r) => ({
        id: r.id,
        projectId: r.project_id,
        endpointId: r.endpoint_id,
        requestId: r.request_id,
        phase: r.phase,
        reservedUsd: usd(r.reserved_nano_usd),
        actualUsd: r.actual_nano_usd === null ? null : usd(r.actual_nano_usd),
        status: r.status,
        estimateBasis: r.estimate_basis,
        billingEvidence: r.billing_evidence,
        createdAt: r.created_at
      }))
    }
  }

  private totals(campaignId: string): { total: number; validation: number; production: number } {
    const rows = this.db
      .prepare(
        `SELECT phase, SUM(COALESCE(actual_nano_usd,reserved_nano_usd)) AS amount
      FROM production_budget_reservations WHERE campaign_id=? AND status!='rejected' GROUP BY phase`
      )
      .all<{ phase: BudgetPhase; amount: number }>(campaignId)
    const validation = rows.find((r) => r.phase === 'validation')?.amount ?? 0
    const production = rows.find((r) => r.phase === 'production')?.amount ?? 0
    return { total: validation + production, validation, production }
  }
}
