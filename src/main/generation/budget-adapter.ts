import { createHash } from 'node:crypto'
import { AppError } from '@shared/ipc/envelope'
import type { FalQueueAdapter } from './adapter'
import type { BudgetPricingRule, ProductionBudgetService } from '../services/production-budget'

const API_ROOT = 'https://api.fal.ai/v1/models'
const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
const pathValue = (input: Record<string, unknown>, path: string): unknown =>
  path.split('.').reduce<unknown>((value, part) => asRecord(value)[part], input)
const positive = (value: unknown, field: string): number => {
  const number = typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number) || number <= 0)
    throw new AppError('INVALID_INPUT', `Budget pricing needs a positive, explicit ${field}.`)
  return number
}

function mediaCount(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + mediaCount(item), 0)
  return Object.entries(asRecord(value)).reduce((sum, [key, item]) => {
    if (/^(image|video|audio)_urls?$/.test(key))
      return sum + (Array.isArray(item) ? item.length : item ? 1 : 0)
    return sum + mediaCount(item)
  }, 0)
}

/** Byte-counting deliberately overestimates tokenized text. Image/audio/video
 * token budgets require a reviewed per-input upper bound; no silent zero. */
export function deriveBillingUnits(
  input: Record<string, unknown>,
  rule: BudgetPricingRule
): number {
  for (const [field, expected] of Object.entries(rule.match)) {
    if (pathValue(input, field) !== expected)
      throw new AppError('INVALID_INPUT', `Budget rule does not cover this ${field} variant.`)
  }
  for (const field of ['model', 'resolution', 'quality']) {
    if (input[field] !== undefined && !(field in rule.match))
      throw new AppError(
        'INVALID_INPUT',
        `Budget pricing has no reviewed ${field} variant for ${rule.endpointId}.`
      )
  }
  const calc = rule.calculation
  const explicitCount = 'countField' in calc ? calc.countField : undefined
  const defaultCount = input['num_images'] ?? input['num_videos'] ?? input['batch_size'] ?? 1
  const count = positive(
    explicitCount ? pathValue(input, explicitCount) : defaultCount,
    explicitCount ?? 'output count'
  )
  let units: number
  if (calc.kind === 'fixed') units = calc.units * count
  else if (calc.kind === 'quantity')
    units = positive(pathValue(input, calc.field), calc.field) * calc.multiplier * count
  else if (calc.kind === 'characters') {
    const text = pathValue(input, calc.field)
    if (typeof text !== 'string' || !text.length)
      throw new AppError('INVALID_INPUT', `Budget pricing needs explicit ${calc.field} text.`)
    units = ([...text].length / calc.perUnit) * count
  } else if (calc.kind === 'tokens') {
    const fields = calc.inputFields
      .map((field) => pathValue(input, field))
      .filter((value) => value !== undefined && value !== null)
    if (!fields.length)
      throw new AppError('INVALID_INPUT', 'Budget pricing cannot count the LLM input.')
    const bytes = fields.reduce<number>(
      (sum, value) =>
        sum + Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8'),
      0
    )
    const media = mediaCount(input)
    if (media > 0 && calc.extraInputTokens <= 0)
      throw new AppError(
        'INVALID_INPUT',
        'Budget pricing needs a verified multimodal input-token bound.'
      )
    units =
      ((bytes +
        256 +
        media * calc.extraInputTokens +
        positive(pathValue(input, calc.maxOutputField), calc.maxOutputField)) /
        calc.perUnit) *
      count
  } else {
    const width = positive(pathValue(input, calc.widthField), calc.widthField)
    const height = positive(pathValue(input, calc.heightField), calc.heightField)
    units = Math.ceil((width * height) / 1_000_000) * count
  }
  if (!Number.isFinite(units) || units <= 0)
    throw new AppError(
      'INVALID_INPUT',
      'No defensible billing-unit bound is available for this request.'
    )
  return units * rule.safetyMultiplier
}

export interface BudgetAdapterOptions {
  budget: ProductionBudgetService
  getProjectId: () => string | null
  getKey: () => string | undefined
  fetch?: typeof fetch
}

/** Account-specific pricing and billing reads. These endpoints do not generate
 * media. Protocol: https://fal.ai/docs/platform-apis/v1/models/pricing/estimate
 * POST uses unit_quantity, and returned unit prices can be account-discounted.
 */
export class FalBudgetPricingClient {
  private readonly request: typeof fetch
  private readonly now: () => number
  private readonly sleep: (milliseconds: number) => Promise<void>
  private readonly cache = new Map<string, { expiresAt: number; value: Record<string, unknown> }>()
  private readonly inflight = new Map<string, Promise<Record<string, unknown>>>()
  constructor(
    private readonly options: Pick<BudgetAdapterOptions, 'getKey' | 'fetch'> & {
      now?: () => number
      sleep?: (milliseconds: number) => Promise<void>
    }
  ) {
    this.request = options.fetch ?? fetch
    this.now = options.now ?? Date.now
    this.sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)))
  }

  accountFingerprint(): string {
    const key = this.options.getKey()?.trim()
    if (!key)
      throw new AppError('CREDENTIAL_MISSING', 'A fal API key is required for account pricing.')
    return createHash('sha256').update(key).digest('hex')
  }

  /** Idempotent pricing/billing only. Never retries a generation submission.
   * Five attempts, at most two minutes of cumulative backoff; a longer server
   * Retry-After stops safely instead of retrying earlier than requested. */
  private async json(
    path: string,
    body?: unknown,
    fingerprint = this.accountFingerprint()
  ): Promise<Record<string, unknown>> {
    let waited = 0
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const key = this.options.getKey()?.trim()
      if (!key || createHash('sha256').update(key).digest('hex') !== fingerprint)
        throw new AppError('CONFLICT', 'The fal account changed during pricing or billing lookup.')
      let response: Response | undefined
      let failure: Error
      try {
        response = await this.request(`${API_ROOT}${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(20_000)
        })
      } catch (error) {
        failure = new AppError(
          'IO_ERROR',
          `fal pricing/billing lookup failed: ${error instanceof Error ? error.message : String(error)}`
        )
      }
      if (response?.ok) {
        const value = asRecord(await response.json())
        if (this.accountFingerprint() !== fingerprint)
          throw new AppError(
            'CONFLICT',
            'The fal account changed during pricing or billing lookup.'
          )
        return value
      }
      if (response) {
        failure = new AppError('IO_ERROR', `fal pricing/billing returned HTTP ${response.status}.`)
        if (![429, 500, 502, 503, 504].includes(response.status)) throw failure
      }
      const retryAfter = response?.headers.get('Retry-After')?.trim()
      const parsedDelay = retryAfter
        ? /^\d+(?:\.\d+)?$/.test(retryAfter)
          ? Number(retryAfter) * 1000
          : Date.parse(retryAfter) - this.now()
        : 0
      const delay = Math.max(2000 * 2 ** attempt, Number.isFinite(parsedDelay) ? parsedDelay : 0)
      if (attempt === 4 || waited + delay > 120_000) throw failure!
      await response?.body?.cancel().catch(() => undefined)
      await this.sleep(delay)
      waited += delay
    }
    throw new AppError('IO_ERROR', 'fal pricing/billing retry limit reached.')
  }

  private cachedJson(
    path: string,
    body: unknown,
    ttl: number,
    fingerprint: string
  ): Promise<Record<string, unknown>> {
    if (this.accountFingerprint() !== fingerprint)
      return Promise.reject(
        new AppError('CONFLICT', 'The fal account changed while estimating this request.')
      )
    const key = `${fingerprint}:${path}:${JSON.stringify(body) ?? ''}`
    const cached = this.cache.get(key)
    if (cached && cached.expiresAt > this.now()) return Promise.resolve(cached.value)
    const pending = this.inflight.get(key)
    if (pending) return pending
    const request = this.json(path, body, fingerprint)
      .then((value) => {
        this.cache.set(key, { value, expiresAt: this.now() + ttl })
        // Bound retained account/request combinations in long-running sessions.
        if (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value!)
        return value
      })
      .finally(() => this.inflight.delete(key))
    this.inflight.set(key, request)
    return request
  }

  async estimate(
    endpointId: string,
    input: Record<string, unknown>,
    rules: BudgetPricingRule[]
  ): Promise<{ estimatedUsd: number; estimateBasis: string }> {
    const rule = rules.find(
      (candidate) =>
        candidate.endpointId === endpointId &&
        Object.entries(candidate.match).every(([field, value]) => pathValue(input, field) === value)
    )
    if (!rule)
      throw new AppError(
        'INVALID_INPUT',
        `No reviewed billing rule covers ${endpointId}. Add its verified unit/rate bounds before generating.`
      )
    // Re-evaluate coverage, units, and the current configured floor on every
    // estimate, including cache hits. Cached account data cannot freeze policy.
    const units = deriveBillingUnits(input, rule)
    const fingerprint = this.accountFingerprint()
    const pricing = await this.cachedJson(
      `/pricing?endpoint_id=${encodeURIComponent(endpointId)}`,
      undefined,
      60_000,
      fingerprint
    )
    const prices = Array.isArray(pricing['prices']) ? pricing['prices'].map(asRecord) : []
    const price = prices.find((item) => item['endpoint_id'] === endpointId)
    if (
      !price ||
      price['currency'] !== 'USD' ||
      String(price['unit']).toLowerCase() !== rule.unit.toLowerCase()
    )
      throw new AppError(
        'INVALID_INPUT',
        `The current fal billing unit/currency does not match the reviewed rule for ${endpointId}.`
      )
    const unitPrice = positive(price['unit_price'], 'account unit price')
    const estimate = await this.cachedJson(
      '/pricing/estimate',
      {
        estimate_type: 'unit_price',
        endpoints: { [endpointId]: { unit_quantity: units } }
      },
      30_000,
      fingerprint
    )
    if (estimate['currency'] !== 'USD')
      throw new AppError('INVALID_INPUT', 'Budget enforcement requires a USD estimate.')
    const total = positive(estimate['total_cost'], 'account cost estimate')
    return {
      estimatedUsd: Math.max(
        total,
        units * unitPrice,
        units * rule.minimumUnitPriceUsd,
        rule.minimumRequestUsd ?? 0
      ),
      estimateBasis: JSON.stringify({
        source: 'fal account unit-price estimate',
        endpointId,
        unit: rule.unit,
        units,
        unitPriceUsd: unitPrice,
        floorUsd: rule.minimumUnitPriceUsd,
        minimumRequestUsd: rule.minimumRequestUsd ?? 0,
        evidence: rule.evidence,
        safetyMultiplier: rule.safetyMultiplier
      })
    }
  }

  /** Missing/eventually-consistent billing keeps the original reserve intact.
   * Only matching authenticated request ids are reconciled; aggregate account
   * totals are never apportioned onto a project by guesswork. */
  async reconcile(
    budget: ProductionBudgetService,
    campaignId?: string,
    onlyRequestId?: string
  ): Promise<number> {
    const fingerprint = this.accountFingerprint()
    const pending = budget
      .pendingBilling(campaignId)
      .filter(
        (item) =>
          item.accountFingerprint === fingerprint &&
          (!onlyRequestId || item.requestId === onlyRequestId)
      )
    if (!pending.length) return 0
    let reconciled = 0
    const endpoints = [...new Set(pending.map((item) => item.endpointId))]
    for (const endpointId of endpoints) {
      const group = pending.filter((item) => item.endpointId === endpointId)
      const ids = new Set(group.map((item) => item.requestId))
      const start = group.map((item) => item.createdAt).sort()[0]!
      let cursor: string | null = null
      let complete = false
      const costs = new Map<string, number>()
      const seen = new Set<string>()
      for (let page = 0; page < 20; page += 1) {
        const query = new URLSearchParams({ endpoint_id: endpointId, start, limit: '100' })
        if (cursor) query.set('cursor', cursor)
        const data = await this.json(`/billing-events?${query.toString()}`)
        const events = Array.isArray(data['billing_events'])
          ? data['billing_events'].map(asRecord)
          : []
        for (const event of events) {
          const requestId = event['request_id']
          const cost = event['cost_estimate_nano_usd']
          if (
            typeof requestId !== 'string' ||
            !ids.has(requestId) ||
            event['endpoint_id'] !== endpointId ||
            typeof cost !== 'number' ||
            !Number.isSafeInteger(cost) ||
            cost < 0
          )
            continue
          const identity = JSON.stringify(event)
          if (seen.has(identity)) continue
          seen.add(identity)
          costs.set(requestId, (costs.get(requestId) ?? 0) + cost)
        }
        if (data['has_more'] === false) {
          complete = true
          break
        }
        if (typeof data['next_cursor'] !== 'string' || data['next_cursor'] === cursor) break
        cursor = data['next_cursor']
      }
      // A truncated listing could omit a second billing line for a request.
      // Keep the upper-bound reservation instead of treating partial data as final.
      if (complete && this.accountFingerprint() === fingerprint)
        for (const [requestId, cost] of costs) {
          if (
            budget.reconcile({
              requestId,
              endpointId,
              costUsd: cost / 1_000_000_000,
              evidence: JSON.stringify({
                source: 'fal billing-events',
                requestId,
                endpointId,
                costNanoUsd: cost,
                checkedAt: new Date().toISOString()
              })
            })
          )
            reconciled += 1
        }
    }
    return reconciled
  }
}

export function createBudgetAdapter(
  inner: FalQueueAdapter,
  options: BudgetAdapterOptions
): FalQueueAdapter {
  const pricing = new FalBudgetPricingClient(options)
  const rejected = (error: unknown): Error =>
    Object.assign(error instanceof Error ? error : new Error(String(error)), {
      submissionRejected: true
    })
  return {
    uploadFile: (path) => inner.uploadFile(path),
    download: (url, path) => inner.download(url, path),
    async submit(endpointId, input) {
      let reservationId: string | null = null
      try {
        const projectId = options.getProjectId()
        if (!projectId) {
          if (options.budget.getSnapshot())
            throw new AppError('CONFLICT', 'An active production budget requires an open project.')
        }
        const context = projectId ? options.budget.context(projectId) : null
        if (context) {
          const fingerprint = pricing.accountFingerprint()
          if (context.accountFingerprint && context.accountFingerprint !== fingerprint)
            throw new AppError('CONFLICT', 'The fal credential changed during this campaign.')
          const estimate = await pricing.estimate(endpointId, input, context.pricingRules)
          if (options.getProjectId() !== projectId || pricing.accountFingerprint() !== fingerprint)
            throw new AppError(
              'CONFLICT',
              'The project or fal account changed while estimating this request.'
            )
          reservationId = options.budget.reserve(context, {
            endpointId,
            ...estimate,
            accountFingerprint: fingerprint
          })
        }
      } catch (error) {
        // Only failures before invoking the adapter are definite non-submissions.
        throw rejected(error)
      }
      try {
        const result = await inner.submit(endpointId, input)
        if (reservationId) options.budget.markSubmitted(reservationId, result.requestId)
        return result
      } catch (error) {
        if (reservationId) {
          if ((error as { submissionRejected?: boolean })?.submissionRejected)
            options.budget.releaseRejected(reservationId)
          else options.budget.markUncertain(reservationId)
        }
        throw error
      }
    },
    async status(endpointId, requestId) {
      try {
        return await inner.status(endpointId, requestId)
      } catch (error) {
        options.budget.markRequestUncertain(requestId)
        throw error
      }
    },
    async result(endpointId, requestId) {
      const result = await inner.result(endpointId, requestId)
      // Reconciliation failure cannot discard generated media. The persisted
      // reservation stays charged and the explicit reconcile action can retry.
      try {
        await pricing.reconcile(options.budget, undefined, requestId)
      } catch {
        /* hold retained */
      }
      return result
    },
    async cancel(endpointId, requestId) {
      options.budget.markRequestUncertain(requestId)
      await inner.cancel(endpointId, requestId)
    }
  }
}
