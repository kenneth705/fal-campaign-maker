import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { globalMigrations } from '@main/db/global'
import { runMigrations } from '@main/db/migrations'
import {
  ProductionBudgetService,
  budgetPricingRuleSchema,
  type ProductionBudgetConfig
} from '@main/services/production-budget'
import {
  createBudgetAdapter,
  deriveBillingUnits,
  FalBudgetPricingClient
} from '@main/generation/budget-adapter'
import type { FalQueueAdapter } from '@main/generation/adapter'

const endpoint = 'fal-ai/test-image'
const rule = budgetPricingRuleSchema.parse({
  endpointId: endpoint,
  unit: 'image',
  calculation: { kind: 'fixed', units: 1 },
  evidence: 'verified fixed test unit'
})
const config: ProductionBudgetConfig = {
  campaignId: 'campaign',
  projectIds: ['one', 'two'],
  enabled: true,
  pricingRules: [rule]
}
describe('shared production budget', () => {
  let root: string, db: Database, budget: ProductionBudgetService
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'fal-budget-'))
    db = openDatabase(join(root, 'global.sqlite'))
    runMigrations(db, globalMigrations)
    budget = new ProductionBudgetService(db)
  })
  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const reserve = (projectId: string, amount: number) =>
    budget.reserve(budget.context(projectId)!, {
      endpointId: endpoint,
      estimatedUsd: amount,
      estimateBasis: 'verified test quote',
      accountFingerprint: 'test-account'
    })

  it('does not activate a new campaign implicitly and enforces shared validation/production allocations', () => {
    expect(budget.context('future-project')).toBeNull()
    budget.configure(config)
    reserve('one', 20)
    expect(() => reserve('two', 6)).toThrow('budget blocked')
    reserve('two', 5)
    budget.configure({ ...config, phase: 'production' })
    reserve('two', 200)
    expect(() => reserve('one', 26)).toThrow('budget blocked')
    reserve('one', 25)
    expect(budget.getSnapshot()).toMatchObject({
      committedUsd: 250,
      remainingUsd: 0,
      validationCommittedUsd: 25,
      productionCommittedUsd: 225
    })
    expect(() => budget.context('unrelated')).toThrow('outside')
  })

  it('retains ambiguous charges after restart and only known billing reduces the reservation', () => {
    budget.configure(config)
    const id = reserve('one', 10)
    budget.markSubmitted(id, 'request-1')
    budget.markUncertain(id)
    db.close()
    db = openDatabase(join(root, 'global.sqlite'))
    budget = new ProductionBudgetService(db)
    expect(budget.getSnapshot()).toMatchObject({ committedUsd: 10, uncertainCount: 1 })
    expect(
      budget.reconcile({
        requestId: 'request-1',
        endpointId: 'wrong',
        costUsd: 1,
        evidence: 'wrong endpoint'
      })
    ).toBe(false)
    expect(budget.getSnapshot()!.committedUsd).toBe(10)
    expect(
      budget.reconcile({
        requestId: 'request-1',
        endpointId: endpoint,
        costUsd: 4,
        evidence: 'authenticated billing event'
      })
    ).toBe(true)
    expect(budget.getSnapshot()!.committedUsd).toBe(4)
  })

  it('rejects stale campaign quotes, changed accounts, cap resets, and lowering the cap below reservations', () => {
    budget.configure(config)
    const old = budget.context('one')!
    budget.configure({ ...config, phase: 'production' })
    expect(() =>
      budget.reserve(old, {
        endpointId: endpoint,
        estimatedUsd: 1,
        estimateBasis: 'old',
        accountFingerprint: 'test-account'
      })
    ).toThrow('campaign changed')
    reserve('one', 30)
    expect(() =>
      budget.reserve(budget.context('two')!, {
        endpointId: endpoint,
        estimatedUsd: 1,
        estimateBasis: 'new account',
        accountFingerprint: 'another-account'
      })
    ).toThrow('credential changed')
    expect(() =>
      budget.configure({ ...config, capUsd: 20, validationAllocationUsd: 0, phase: 'production' })
    ).toThrow('below money')
    expect(() => budget.configure({ ...config, capUsd: 251 })).toThrow()
    budget.configure({ ...config, enabled: false })
    expect(budget.context('future-project')).toBeNull()
    expect(budget.getSnapshot('campaign')!.committedUsd).toBe(30)
  })

  function harness(price = 2) {
    let index = 0
    const inner: FalQueueAdapter = {
      submit: vi.fn(async () => ({ requestId: `r${++index}` })),
      uploadFile: vi.fn(async () => ''),
      status: vi.fn(async () => ({ phase: 'completed' as const })),
      result: vi.fn(async () => ({ ok: true })),
      cancel: vi.fn(async () => {}),
      download: vi.fn(async () => {})
    }
    const http = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/pricing/estimate')) {
        const body = JSON.parse(String(init?.body)) as {
          endpoints: Record<string, { unit_quantity: number }>
        }
        return new Response(
          JSON.stringify({
            total_cost: price * body.endpoints[endpoint]!.unit_quantity,
            currency: 'USD'
          })
        )
      }
      if (String(url).includes('/billing-events'))
        return new Response(
          JSON.stringify({ billing_events: [], has_more: false, next_cursor: null })
        )
      return new Response(
        JSON.stringify({
          prices: [{ endpoint_id: endpoint, unit: 'image', unit_price: price, currency: 'USD' }]
        })
      )
    })
    const opts = {
      budget,
      getProjectId: () => 'one',
      getKey: () => 'test-key',
      fetch: http as typeof fetch
    }
    return {
      inner,
      http,
      adapter: createBudgetAdapter(inner, opts),
      pricing: new FalBudgetPricingClient(opts)
    }
  }

  it('uses account pricing and the official unit_quantity protocol before reserving and submitting', async () => {
    budget.configure(config)
    const { inner, http, adapter } = harness()
    await adapter.submit(endpoint, { num_images: 3 })
    expect(inner.submit).toHaveBeenCalledOnce()
    const post = http.mock.calls.find(([url]) => String(url).includes('/pricing/estimate'))!
    expect(JSON.parse(String(post[1]?.body))).toEqual({
      estimate_type: 'unit_price',
      endpoints: { [endpoint]: { unit_quantity: 3 } }
    })
    expect(budget.getSnapshot()!.reservations[0]).toMatchObject({
      requestId: 'r1',
      reservedUsd: 6,
      status: 'submitted'
    })
  })

  it('atomically reserves concurrent submissions against the same $25 validation pool', async () => {
    budget.configure(config)
    const { inner, adapter } = harness(20)
    const results = await Promise.allSettled([
      adapter.submit(endpoint, {}),
      adapter.submit(endpoint, {})
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(inner.submit).toHaveBeenCalledOnce()
    expect(budget.getSnapshot()!.committedUsd).toBe(20)
  })

  it('blocks unknown units/variants before submission and preserves unbudgeted adapter failure semantics', async () => {
    budget.configure(config)
    const { inner, adapter } = harness()
    await expect(adapter.submit('unknown/endpoint', {})).rejects.toMatchObject({
      submissionRejected: true
    })
    await expect(adapter.submit(endpoint, { resolution: '4K' })).rejects.toMatchObject({
      submissionRejected: true
    })
    expect(inner.submit).not.toHaveBeenCalled()
    budget.configure({ ...config, enabled: false })
    const ambiguous = new Error('connection lost')
    vi.mocked(inner.submit).mockRejectedValueOnce(ambiguous)
    await expect(adapter.submit(endpoint, {})).rejects.toBe(ambiguous)
    expect(ambiguous).not.toHaveProperty('submissionRejected')
  })

  it('releases only definite submit rejections and never treats cancellation as free', async () => {
    budget.configure(config)
    const { inner, adapter } = harness()
    vi.mocked(inner.submit).mockRejectedValueOnce(
      Object.assign(new Error('invalid input'), { submissionRejected: true })
    )
    await expect(adapter.submit(endpoint, {})).rejects.toThrow('invalid input')
    expect(budget.getSnapshot()!.committedUsd).toBe(0)
    vi.mocked(inner.submit).mockRejectedValueOnce(new Error('socket closed after acceptance'))
    await expect(adapter.submit(endpoint, {})).rejects.toThrow('socket closed')
    expect(budget.getSnapshot()!.committedUsd).toBe(2)
    const submitted = await adapter.submit(endpoint, {})
    await adapter.cancel(endpoint, submitted.requestId)
    expect(budget.getSnapshot()).toMatchObject({ committedUsd: 4, uncertainCount: 2 })
  })

  it('reconciles all billing lines for a request while ignoring unrelated requests', async () => {
    budget.configure(config)
    const { adapter, http, pricing } = harness(5)
    await adapter.submit(endpoint, {})
    http.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            has_more: false,
            next_cursor: null,
            billing_events: [
              {
                request_id: 'r1',
                endpoint_id: endpoint,
                cost_estimate_nano_usd: 1_000_000_000,
                timestamp: 'one'
              },
              {
                request_id: 'r1',
                endpoint_id: endpoint,
                cost_estimate_nano_usd: 2_000_000_000,
                timestamp: 'two'
              },
              {
                request_id: 'other',
                endpoint_id: endpoint,
                cost_estimate_nano_usd: 100_000_000_000,
                timestamp: 'three'
              }
            ]
          })
        )
    )
    expect(await pricing.reconcile(budget)).toBe(1)
    expect(budget.getSnapshot()!.committedUsd).toBe(3)
    http.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            has_more: false,
            billing_events: [
              { request_id: 'r1', endpoint_id: endpoint, cost_estimate_nano_usd: 4_000_000_000 }
            ]
          })
        )
    )
    expect(await pricing.reconcile(budget)).toBe(1)
    expect(budget.getSnapshot()!.committedUsd).toBe(4)
    const otherAccount = new FalBudgetPricingClient({
      getKey: () => 'other-account',
      fetch: http as typeof fetch
    })
    const beforeCalls = http.mock.calls.length
    expect(await otherAccount.reconcile(budget)).toBe(0)
    expect(http.mock.calls).toHaveLength(beforeCalls)
  })

  it('retains the reserve if billing pagination does not explicitly finish', async () => {
    budget.configure(config)
    const { adapter, http, pricing } = harness(5)
    await adapter.submit(endpoint, {})
    http.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            billing_events: [
              { request_id: 'r1', endpoint_id: endpoint, cost_estimate_nano_usd: 1_000_000_000 }
            ]
          })
        )
    )
    expect(await pricing.reconcile(budget)).toBe(0)
    expect(budget.getSnapshot()!.committedUsd).toBe(5)
  })
})

describe('defensible billing units', () => {
  it('bounds text input plus maximum output and refuses unbounded media input', () => {
    const tokens = budgetPricingRuleSchema.parse({
      endpointId: 'router',
      unit: 'token',
      match: { model: 'verified-model' },
      calculation: { kind: 'tokens', inputFields: ['prompt'], maxOutputField: 'max_tokens' },
      evidence: 'verified token bound'
    })
    expect(
      deriveBillingUnits({ model: 'verified-model', prompt: 'hello', max_tokens: 1000 }, tokens)
    ).toBeGreaterThan(1000)
    expect(() =>
      deriveBillingUnits(
        { model: 'verified-model', prompt: 'look', max_tokens: 1000, image_urls: ['one'] },
        tokens
      )
    ).toThrow('multimodal')
    expect(() => deriveBillingUnits({ model: 'verified-model', prompt: 'hello' }, tokens)).toThrow(
      'max_tokens'
    )
  })
  it('includes output count and rounds each image up to a whole megapixel', () => {
    const pixels = budgetPricingRuleSchema.parse({
      endpointId: endpoint,
      unit: 'megapixel',
      calculation: {
        kind: 'megapixels',
        widthField: 'image_size.width',
        heightField: 'image_size.height'
      },
      evidence: 'verified pixels'
    })
    expect(
      deriveBillingUnits({ image_size: { width: 1200, height: 1200 }, num_images: 3 }, pixels)
    ).toBe(6)
  })
})

describe('account pricing retry and cache', () => {
  const success = (url: string | URL | Request) =>
    new Response(
      JSON.stringify(
        String(url).includes('/pricing/estimate')
          ? { currency: 'USD', total_cost: 2 }
          : { prices: [{ endpoint_id: endpoint, unit: 'image', unit_price: 2, currency: 'USD' }] }
      )
    )

  it('honors seconds and HTTP-date Retry-After on GET and POST without a generation submit', async () => {
    const now = 1_000_000
    let gets = 0,
      posts = 0
    const request = vi.fn(async (url: string | URL | Request) => {
      const post = String(url).includes('/pricing/estimate')
      if ((!post && gets++ === 0) || (post && posts++ === 0))
        return new Response('', {
          status: 429,
          headers: { 'Retry-After': post ? new Date(now + 7000).toUTCString() : '3' }
        })
      return success(url)
    })
    const sleep = vi.fn(async (milliseconds: number) => {
      void milliseconds
    })
    const client = new FalBudgetPricingClient({
      getKey: () => 'account-a',
      fetch: request as typeof fetch,
      now: () => now,
      sleep
    })
    expect((await client.estimate(endpoint, {}, [rule])).estimatedUsd).toBe(2)
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([3000, 7000])
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('bounds transient retries and never retries permanent authentication errors', async () => {
    const sleep = vi.fn(async (milliseconds: number) => {
      void milliseconds
    })
    const request = vi.fn(async () => new Response('', { status: 429 }))
    const client = new FalBudgetPricingClient({
      getKey: () => 'account-a',
      fetch: request as typeof fetch,
      sleep
    })
    await expect(client.estimate(endpoint, {}, [rule])).rejects.toThrow(
      'fal pricing/billing returned HTTP 429'
    )
    expect(request).toHaveBeenCalledTimes(5)
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([2000, 4000, 8000, 16000])
    request.mockClear().mockImplementation(async () => new Response('', { status: 401 }))
    await expect(client.estimate(endpoint, {}, [rule])).rejects.toThrow('HTTP 401')
    expect(request).toHaveBeenCalledOnce()
    request
      .mockClear()
      .mockImplementation(
        async () => new Response('', { status: 429, headers: { 'Retry-After': '3600' } })
      )
    await expect(client.estimate(endpoint, {}, [rule])).rejects.toThrow('HTTP 429')
    expect(request).toHaveBeenCalledOnce()
  })

  it('retries transport/server errors only inside account lookup', async () => {
    let attempts = 0
    const request = vi.fn(async (url: string | URL | Request) => {
      attempts += 1
      if (attempts === 1) throw new TypeError('connection reset')
      if (attempts === 2) return new Response('', { status: 503 })
      return success(url)
    })
    const sleep = vi.fn(async (milliseconds: number) => {
      void milliseconds
    })
    const client = new FalBudgetPricingClient({
      getKey: () => 'account-a',
      fetch: request as typeof fetch,
      sleep
    })
    await expect(client.estimate(endpoint, {}, [rule])).resolves.toMatchObject({ estimatedUsd: 2 })
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([2000, 4000])
  })

  it('uses separate TTLs, rechecks rule coverage/floors, and isolates credentials', async () => {
    let now = 0,
      key = 'account-a'
    const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      void init
      return success(url)
    })
    const client = new FalBudgetPricingClient({
      getKey: () => key,
      fetch: request as typeof fetch,
      now: () => now
    })
    await client.estimate(endpoint, {}, [rule])
    expect(request).toHaveBeenCalledTimes(2)
    expect(
      (await client.estimate(endpoint, {}, [{ ...rule, minimumUnitPriceUsd: 9 }])).estimatedUsd
    ).toBe(9)
    expect(request).toHaveBeenCalledTimes(2)
    expect(
      (await client.estimate(endpoint, {}, [{ ...rule, minimumRequestUsd: 12 }])).estimatedUsd
    ).toBe(12)
    expect(
      (await client.estimate(endpoint, {}, [{ ...rule, minimumRequestUsd: 1 }])).estimatedUsd
    ).toBe(2)
    expect(request).toHaveBeenCalledTimes(2)
    await expect(client.estimate(endpoint, { resolution: '4k' }, [rule])).rejects.toThrow(
      'reviewed resolution'
    )
    expect(request).toHaveBeenCalledTimes(2)
    now = 31_000
    await client.estimate(endpoint, {}, [rule])
    expect(request).toHaveBeenCalledTimes(3)
    now = 61_000
    await client.estimate(endpoint, {}, [rule])
    expect(request).toHaveBeenCalledTimes(5)
    key = 'account-b'
    await client.estimate(endpoint, {}, [rule])
    expect(request).toHaveBeenCalledTimes(7)
    expect(
      request.mock.calls
        .slice(-2)
        .every((call) => new Headers(call[1]?.headers).get('Authorization') === 'Key account-b')
    ).toBe(true)
  })

  it('deduplicates concurrent account reads while each caller applies its current floor', async () => {
    const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      void init
      return success(url)
    })
    const client = new FalBudgetPricingClient({
      getKey: () => 'account-a',
      fetch: request as typeof fetch
    })
    const results = await Promise.all([
      client.estimate(endpoint, {}, [rule]),
      client.estimate(endpoint, {}, [{ ...rule, minimumUnitPriceUsd: 8 }])
    ])
    expect(results.map((result) => result.estimatedUsd)).toEqual([2, 8])
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('stops a retry when the credential changes and never populates the other account cache', async () => {
    let key = 'account-a'
    const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      void init
      return success(url)
    })
    request.mockImplementationOnce(async () => new Response('', { status: 429 }))
    const client = new FalBudgetPricingClient({
      getKey: () => key,
      fetch: request as typeof fetch,
      sleep: async () => {
        key = 'account-b'
      }
    })
    await expect(client.estimate(endpoint, {}, [rule])).rejects.toThrow('account changed')
    expect(request).toHaveBeenCalledOnce()
    await client.estimate(endpoint, {}, [rule])
    expect(request).toHaveBeenCalledTimes(3)
  })
})
