import { describe, expect, it, vi } from 'vitest'
import type { Concept } from '@shared/campaign/domain'
import { CampaignService } from './service'

const base: Concept = {
  id: 'c1',
  title: 'Faster Than Real Time',
  hook: 'hook',
  message: 'message',
  compositionIdea: 'idea',
  headline: 'Faster Than Real Time',
  subhead: 'Cinematic video for builders.',
  cta: 'Try H3 Max',
  voScript: 'Old VO.',
  voDirection: 'Dry.',
  musicDirection: 'Minimal pulse.',
  sfxDirection: 'Whoosh.',
  mediaPlan: [{ role: 'background', description: 'bg', prompt: 'bg prompt', endpoint: null, source: 'generate', assets: [] }],
  montage: [{ subject: 'Food', prompt: 'food prompt' }],
  beats: ['Prompt.', 'Render.'],
  overlays: [],
  whyItFits: 'Because.',
  status: 'proposed',
  createdAt: '2026-09-30T00:00:00.000Z'
}

describe('campaign concept revision from chat', () => {
  it('changes only the fields the model sent (Zod defaults must not blank the rest)', async () => {
    const reviseConcept = vi.fn((_campaignId: string, _previousId: string, body: Concept) => ({ ...body, id: 'c2', version: 2 }))
    const store = {
      listConcepts: vi.fn().mockReturnValue([base]),
      listMessages: vi.fn().mockReturnValue([]),
      appendMessage: vi.fn(),
      reviseConcept
    }
    const campaign = { id: 'campaign', stage: 'concepts', brief: {} }
    const service = Object.create(CampaignService.prototype) as CampaignService
    const raw = JSON.stringify({
      kind: 'revise',
      conceptId: 'c1',
      changes: { headline: 'Faster than real time.', voScript: 'Blink and it is done.' },
      note: 'Headline and VO',
      reply: 'Updated headline and VO.'
    })
    Reflect.set(service, 'deps', {
      llm: {
        submitJsonWithRetry: async (_m: string, _s: string, _u: string, parse: (raw: string) => { success: boolean; data?: unknown; error?: string }) => {
          const result = parse(raw)
          if (!result.success) throw new Error(result.error)
          return { data: result.data }
        }
      }
    })
    Reflect.set(service, 'model', 'test-model')
    Reflect.set(service, 'context', () => ({ store, campaign }))
    Reflect.set(service, 'mentionables', () => [])
    Reflect.set(service, 'assetLines', () => [])
    Reflect.set(service, 'changed', vi.fn())
    Reflect.set(service, 'notify', vi.fn())
    const conceptTurn = Reflect.get(service, 'conceptTurn') as (p: string, l: string, i: unknown[]) => Promise<unknown>
    await conceptTurn.call(service, 'project', 'change the headline', [])
    expect(reviseConcept).toHaveBeenCalledOnce()
    const merged = reviseConcept.mock.calls[0]![2]
    expect(merged.headline).toBe('Faster than real time.')
    expect(merged.voScript).toBe('Blink and it is done.')
    expect(merged.subhead).toBe(base.subhead)
    expect(merged.cta).toBe(base.cta)
    expect(merged.musicDirection).toBe(base.musicDirection)
    expect(merged.sfxDirection).toBe(base.sfxDirection)
    expect(merged.beats).toEqual(base.beats)
    expect(merged.montage).toEqual(base.montage)
    expect(merged.mediaPlan).toEqual(base.mediaPlan)
    expect(merged.whyItFits).toBe(base.whyItFits)
  })
})
