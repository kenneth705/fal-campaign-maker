import { describe, expect, it } from 'vitest'
import { emptyBrief } from './domain'
import { fillPlacementPresetIds } from './placements'

describe('fillPlacementPresetIds', () => {
  it('fills every matching still and video size for named placements', () => {
    const brief = {
      ...emptyBrief(),
      wantsStatic: true,
      wantsVideo: true,
      channels: [
        { platform: 'Instagram', placement: 'Stories', presetIds: [], paid: null },
        { platform: 'LinkedIn', placement: 'single image ads', presetIds: [], paid: null }
      ]
    }
    const filled = fillPlacementPresetIds(brief)
    expect(filled.channels[0]?.presetIds).toEqual(['meta-ig-stories-image', 'meta-ig-stories-video'])
    expect(filled.channels[1]?.presetIds).toEqual(['li-image-square', 'li-image-landscape', 'li-image-portrait'])
    expect(brief.channels[0]?.presetIds).toEqual([])
  })

  it('uses only requested kinds and preserves explicit selections', () => {
    const brief = {
      ...emptyBrief(),
      wantsStatic: true,
      wantsVideo: false,
      channels: [
        { platform: 'instagram stories', placement: null, presetIds: [], paid: null },
        { platform: 'Instagram', placement: 'Feed', presetIds: ['meta-ig-feed-video'], paid: null }
      ]
    }
    const filled = fillPlacementPresetIds(brief)
    expect(filled.channels[0]?.presetIds).toEqual(['meta-ig-stories-image'])
    expect(filled.channels[1]?.presetIds).toEqual(['meta-ig-feed-video'])
  })

  it('maps a platform-only channel to that platform\'s primary preset (YouTube)', () => {
    const brief = { ...emptyBrief(), wantsStatic: true, wantsVideo: true, channels: [{ platform: 'YouTube', placement: null, presetIds: [], paid: null }] }
    expect(fillPlacementPresetIds(brief).channels[0]?.presetIds).toEqual(['yt-video-landscape'])
  })

  it('leaves unknown placements and unknown media kinds for manual selection', () => {
    const brief = {
      ...emptyBrief(),
      wantsStatic: true,
      channels: [{ platform: 'Instagram', placement: 'Carousel', presetIds: [], paid: null }]
    }
    expect(fillPlacementPresetIds(brief).channels[0]?.presetIds).toEqual([])
    const unknownKinds = { ...brief, wantsStatic: null }
    expect(fillPlacementPresetIds(unknownKinds)).toBe(unknownKinds)
  })
})
