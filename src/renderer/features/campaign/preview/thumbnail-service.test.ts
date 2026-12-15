import { describe, expect, it } from 'vitest'
import type { CampaignComposition } from '@shared/campaign/composition'
import { thumbnailTime } from './thumbnail-service'

function documentWith(duration: number, layers: CampaignComposition['layers'] = [], kind: 'video' | 'static' = 'video'): CampaignComposition {
  return { output: { kind, duration }, layers } as CampaignComposition
}

describe('thumbnailTime', () => {
  it('uses the completed motion end card when its timing is available', () => {
    const endCard = {
      id: 'headline-outro',
      name: 'Headline (end card)',
      timing: { start: 10, end: 15 }
    } as CampaignComposition['layers'][number]
    expect(thumbnailTime(documentWith(15, [endCard]))).toBe(11.5)
  })

  it('uses 60% of the full video when there is no end card, without an early cap', () => {
    expect(thumbnailTime(documentWith(15))).toBe(9)
  })

  it('uses the first frame for stills', () => {
    expect(thumbnailTime(documentWith(0, [], 'static'))).toBe(0)
  })
})
