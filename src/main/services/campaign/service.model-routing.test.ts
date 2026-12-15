import { describe, expect, it, vi } from 'vitest'
import { emptyBrief } from '@shared/campaign/domain'
import { CAMPAIGN_FAST_MODEL, CAMPAIGN_LLM_MODEL, CampaignService } from './service'

function harness(opts: { failFast?: boolean } = {}) {
  const brief = emptyBrief()
  const campaign = { id: 'campaign', stage: 'brief', brief, revision: 1 }
  const store = {
    listMessages: vi.fn().mockReturnValue([{ role: 'user', text: 'We sell Harbor Haulers.', at: '2026-10-01T00:00:00.000Z', meta: {} }]),
    appendMessage: vi.fn(),
    updateBrief: vi.fn()
  }
  const calls: Array<{ kind: string; model: string }> = []
  const adapterSubmit = vi.fn(async (_endpoint: string, input: { model: string }) => {
    calls.push({ kind: 'vision', model: input.model })
    return { requestId: 'r1' }
  })
  const service = Object.create(CampaignService.prototype) as CampaignService
  Reflect.set(service, 'deps', {
    llm: {
      submitAndWait: async (model: string) => {
        calls.push({ kind: 'text', model })
        if (opts.failFast) throw new Error('model unavailable')
        return { output: 'What is the product?', usage: {}, truncated: false }
      },
      submitJsonWithRetry: async (model: string) => {
        calls.push({ kind: 'json', model })
        return { data: brief }
      }
    },
    adapter: {
      submit: adapterSubmit,
      uploadFile: async () => 'https://example.invalid/a.png',
      status: async () => ({ phase: 'completed' }),
      result: async () => ({ data: { output: 'I see the logo.' } })
    },
    logger: { warn: vi.fn(), info: vi.fn() }
  })
  Reflect.set(service, 'model', CAMPAIGN_LLM_MODEL)
  Reflect.set(service, 'fastModel', CAMPAIGN_FAST_MODEL)
  Reflect.set(service, 'context', () => ({ store, campaign }))
  Reflect.set(service, 'assetLines', () => [])
  Reflect.set(service, 'mentionLines', () => [])
  Reflect.set(service, 'changed', vi.fn())
  const interviewTurn = Reflect.get(service, 'interviewTurn') as (p: string, l: string, i: unknown[]) => Promise<void>
  return { run: (images: unknown[] = []) => interviewTurn.call(service, 'project', 'We sell Harbor Haulers.', images), calls, store }
}

describe('campaign model routing', () => {
  it('uses a different, pinned fast model for the interview', () => {
    expect(CAMPAIGN_FAST_MODEL).toBe('openai/gpt-5.6-terra')
    expect(CAMPAIGN_FAST_MODEL).not.toBe(CAMPAIGN_LLM_MODEL)
  })

  it('routes the interview reply and the brief extraction to the fast model and records it', async () => {
    const { run, calls, store } = harness()
    await run()
    expect(calls).toEqual([{ kind: 'text', model: CAMPAIGN_FAST_MODEL }, { kind: 'json', model: CAMPAIGN_FAST_MODEL }])
    expect(store.appendMessage).toHaveBeenCalledWith('campaign', expect.objectContaining({ meta: { kind: 'interview', model: CAMPAIGN_FAST_MODEL } }))
  })

  it('routes the interview vision branch to the fast model', async () => {
    const { run, calls } = harness()
    await run([{ path: '/tmp/a.png', label: 'User screenshot (this message): a.png' }])
    expect(calls[0]).toEqual({ kind: 'vision', model: CAMPAIGN_FAST_MODEL })
  })

  it('surfaces a fast-model failure without falling back to Opus', async () => {
    const { run, calls } = harness({ failFast: true })
    await expect(run()).rejects.toThrow('model unavailable')
    expect(calls.every((call) => call.model === CAMPAIGN_FAST_MODEL)).toBe(true)
  })
})
